#!/usr/bin/env node
// 真窗口验段落排版、空行与键盘输入。只使用隔离文件，窗口按仓库约定离屏。
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import ts from 'typescript'
import { assertBuildFresh } from './build-freshness.mjs'
import { verifyWorkdir, stopVerifyApp, waitForDebugPort } from './verify-workdir.mjs'

assertBuildFresh()
const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')

let count = 0
function check(name, actual, expected = true) {
  assert.deepEqual(actual, expected, name)
  console.log('✓ ' + name)
  count++
}

// 直接加载产品源码，不导出测试专用接口。全量算法是增量更新的独立 oracle。
const require = createRequire(import.meta.url)
const { Compartment, EditorState, StateEffect, StateField, Text } = require('@codemirror/state')
const { markdown } = require('@codemirror/lang-markdown')
const { history, undo, redo } = require('@codemirror/commands')
const { syntaxTree, ensureSyntaxTree } = require('@codemirror/language')
const { BlockWrapper, EditorView, keymap } = require('@codemirror/view')
const refresh = StateEffect.define()
let mathScans = 0
function loadSource(path, extra = '') {
  const source = readFileSync(join(ROOT, path), 'utf8') + extra
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const exports = {}
  vm.runInThisContext(`(function(require,exports){${code}\n})`)((name) => {
    if (name === './math-scan' && path.endsWith('/paragraph-layout.ts')) {
      const math = loadSource('src/renderer/editor/math-scan.ts')
      return { ...math, scanMath: (...args) => { mathScans++; return math.scanMath(...args) } }
    }
    if (name.startsWith('.')) return loadSource(join(path, '..', name + '.ts'))
    return require(name)
  }, exports)
  return exports
}
const { buildLayout, paragraphLayoutField, visibleSelection } = loadSource('src/renderer/editor/paragraph-layout.ts',
  '\nexport { buildLayout, paragraphLayoutField, visibleSelection }')
const { markdownBase } = loadSource('src/renderer/editor/state.ts', '\nexport { markdownBase }')
const language = markdown({ base: markdownBase, addKeymap: false })
{
  const { listInput } = loadSource('src/renderer/editor/list-input.ts')
  const doc = '- 甲\n\n  乙'
  const state = EditorState.create({ doc, selection: { anchor: doc.length },
    extensions: [language, listInput, EditorState.readOnly.of(true)] })
  const enter = state.facet(keymap).flat().find(binding => binding.key === 'Enter')
  check('只读列表续段按 Enter 放行且不修改文档', enter.run({ state, dispatch: () => assert.fail('只读回车尝试修改文档') }), false)
}
function snapshot(layout) {
  const ranges = set => {
    const result = []
    for (let c = set.iter(); c.value; c.next()) {
      const { widget, ...spec } = c.value.spec
      result.push([c.from, c.to, spec, widget ? [widget.constructor.name, widget.heading ?? null, widget.quote && { ...widget.quote } || null] : null])
    }
    return result.sort((a, b) => a[0] - b[0] || a[1] - b[1] || JSON.stringify(a).localeCompare(JSON.stringify(b)))
  }
  const list = set => {
    const result = []
    for (let c = set.iter(); c.value; c.next()) result.push([c.from, c.to, c.value])
    return result
  }
  return JSON.parse(JSON.stringify({ decorations: ranges(layout.decorations), atomic: ranges(layout.atomic),
    gaps: list(layout.gaps).map(([from, right, mark]) => ({ from, to: from + mark.hidden, right })),
    blocks: list(layout.blocks).map(([from, to, mark]) => ({ from, to, contentFrom: from + mark.content, heading: mark.heading, prose: mark.prose })),
    protected: layout.protected, cursorRanges: list(layout.atomic).map(([from, to]) => ({ from, to })) }))
}
function equivalent(state, label) {
  const layout = snapshot(state.field(paragraphLayoutField))
  assert.deepEqual(layout, snapshot(buildLayout(state)), label)
  // 二分查找依赖源码顺序，容器首尾和嵌套区间也不能交错。
  for (const ranges of [layout.gaps, layout.cursorRanges]) {
    for (let i = 1; i < ranges.length; i++) {
      assert.ok((ranges[i - 1].right ?? ranges[i - 1].to) <= ranges[i].from, label)
    }
  }
}
const fence = '`'.repeat(3)
const fixtures = [
  '', '\n\n\n\n', '甲\n\n## 乙\n\n\n\n丙\n\n',
  '---\ntitle: 属性\n---\n\n正文\n\n## 标题',
  '前文\n\n$$\na\n\nb\n$$\n\n后文\n\n\\[x^2\\]\n\n末段',
  '前文\n\n' + fence + 'md\n代码\n\n$$\n' + fence + '\n\n> 引用\n>\n> 下行\n\n- 列表\n\n- 另一项\n\n后文',
  '## 标题\n\n| 甲 | 乙 |\n| --- | --- |\n| 值 | `$x$` |\n\n<div>HTML</div>\n\n[x]: /url\n\n末段\n',
  '说明\n\n-\t\n\n1.\t\n\n-\n\n- 真列表\n\n-\tx\n  - 子项\n\n末段',
  // 引用、列表内部的分隔：两段之间、三个空行起的空段、引用开头和末尾的空 `>`、嵌套与表格。
  // 多段嵌套的长容器：改动落在容器中间时只重排容器里的几块，前后都有没碰到的块。
  Array.from({ length: 4 }, (_, i) => `> 引${i}\n>\n> - 项${i}\n>\n>   续${i}\n>\n>   > 内${i}\n>   >\n>   > 内二\n>\n> 尾${i}`).join('\n\n')
    + '\n\n' + Array.from({ length: 4 }, (_, i) => `- 项${i}\n\n  续${i}\n\n  > 引${i}\n  >\n  > 二\n\n  - 子${i}\n\n    子续`).join('\n\n'),
  '> 甲\n>\n> 乙\n>\n>\n>\n> 丙\n>\n> \n\n后文',
  '> \n>\n> 首段\n\n- 甲\n\n  乙\n\n- 丙\n\n  - 子\n\n  - 子二\n',
  '> - 甲\n>\n>   乙\n>\n> > 内\n> >\n> > 内二\n>\n> 末\n',
  '> | A | B |\n> |---|---|\n> | x | y |\n>\n> 后文\n\n- 项\n\n  | A |\n  |---|\n  | x |\n\n  后\n',
  '> - 项\n>\n>   续\n>\n>   > 内\n>   >\n>   >>\n> 尾',
]
let seed = 184
const random = n => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % n }
const inserts = ['字', 'x', '\n', '\n\n', ' ', '## ', '$$', '\\[', '\\]', fence, '- ', '> ', '[x]: /url', '|', '\t', '😀', '\n>', '\n> ', '>']
for (const [index, fixture] of fixtures.entries()) {
  let state = EditorState.create({ doc: fixture, extensions: [language, paragraphLayoutField] })
  equivalent(state, '初始 ' + index)
  for (let step = 0; step < 180; step++) {
    const from = random(state.doc.length + 1), to = Math.min(state.doc.length, from + random(8))
    const changes = [{ from, to, insert: inserts[random(inserts.length)] }]
    if (step % 9 === 0 && to < state.doc.length) changes.push({ from: to + 1, insert: '\n### 新块\n\n' })
    state = state.update({ changes, filter: false }).state
    equivalent(state, `随机序列 ${index}/${step}`)
    if (step % 13 === 0) {
      state = state.update({ effects: refresh.of(null) }).state
      equivalent(state, `刷新 ${index}/${step}`)
    }
  }
  check('增量与全量对拍：编辑序列 ' + index, true)
}
// 引用、列表的边界最容易漏算增量：在小文档的每个位置插入或删除一个字，增量结果都要和全量一致。
for (const fixture of ['> 甲\n', '> 甲\n>\n> ', '> 甲\n>\n> 乙\n\n后', '- 甲\n\n  乙\n\n- 丙', '> > 内\n>\n> 外',
  '- 甲\n\n  > \n\n- 乙', '- > 甲\n>\n>\n> 乙']) {
  for (let pos = 0; pos <= fixture.length; pos++) {
    for (const edit of ['>', '\n>', '\n> ', '\n', ' ', 'x', '']) {
      if (!edit && pos === fixture.length) continue
      const base = EditorState.create({ doc: fixture, extensions: [language, paragraphLayoutField] })
      const next = base.update({ changes: edit ? { from: pos, insert: edit } : { from: pos, to: pos + 1 }, filter: false }).state
      equivalent(next, `容器边界 ${JSON.stringify(fixture)} @${pos} ${JSON.stringify(edit)}`)
    }
  }
}
check('容器边界逐位编辑与全量对拍', true)
{
  let state = EditorState.create({ doc: '- > 甲\n>\n>\n> 乙', selection: { anchor: 2 },
    extensions: [language, paragraphLayoutField, visibleSelection, history()] })
  const view = { get state() { return state }, dispatch: tr => { state = tr.state } }
  state = state.update({ changes: { from: 1, to: 2 }, selection: { anchor: 1 }, userEvent: 'delete.backward' }).state
  equivalent(state, '列表变正文后重排跨过块边界的引用分隔')
  check('跨块分隔中的鼠标落点与重开一致', state.update({ selection: { anchor: 7 }, userEvent: 'select.pointer' }).state.selection.main.head, 6)
  assert.ok(undo(view))
  equivalent(state, '撤销后跨块分隔与全量一致')
  assert.ok(redo(view))
  equivalent(state, '重做不会重复添加空段装饰')
  check('撤销和重做跨块分隔与全量对拍', true)
}
{
  // 容器内部的块和顶层段落走同一套增量排版：在长文、长列表、长引用里打字只重排改动附近。
  // 排版字段前后各放一个计时字段，只量排版这一步；和同一份文档整份重排一次比。取三次里最小的。
  let started = 0, spent = 0
  const before = StateField.define({ create: () => 0, update: () => { started = performance.now(); return 0 } })
  const after = StateField.define({ create: () => 0, update: () => { spent += performance.now() - started; return 0 } })
  const measure = (name, doc) => {
    let perKey = Infinity, rebuild = Infinity
    for (let round = 0; round < 3; round++) {
      let long = EditorState.create({ doc, extensions: [language, before, paragraphLayoutField, after] })
      ensureSyntaxTree(long, long.doc.length, 10000)
      long = long.update({}).state
      const begin = performance.now()
      buildLayout(long)
      rebuild = Math.min(rebuild, performance.now() - begin)
      for (let i = 0; i < 5; i++) long = long.update({ changes: { from: 4 + i, insert: '字' } }).state
      spent = 0
      for (let i = 0; i < 40; i++) long = long.update({ changes: { from: 10 + i, insert: '字' } }).state
      perKey = Math.min(perKey, spent / 40)
    }
    console.log(`${name}：每键排版 ${perKey.toFixed(3)}ms，整份重排 ${rebuild.toFixed(2)}ms`)
    check(`${name}每键排版不到整份重排的二十分之一`, perKey < rebuild / 20)
  }
  measure('六千段正文', Array.from({ length: 6000 }, (_, i) => `第 ${i} 段`).join('\n\n'))
  measure('三千项松散列表', Array.from({ length: 3000 }, (_, i) => `- 第 ${i} 项\n\n  续段 ${i}`).join('\n\n'))
  measure('六千段引用', Array.from({ length: 6000 }, (_, i) => `> 第 ${i} 段`).join('\n>\n'))
}
// 标记后不是空格的「列表」屏幕上是普通文字，按正文处理；只要有一行真画成列表，整块就是列表。
for (const [doc, prose] of [
  ['-\t', true], ['1.\t', true], ['-', true], ['1.', true], ['-\t甲\n-\t乙', true],
  ['- 甲', false], ['1. 甲', false], ['- ', false], ['-\t甲\n- 乙', false], ['-\tx\n  - 子项', false],
]) {
  const state = EditorState.create({ doc: '说明\n\n' + doc, extensions: [language, paragraphLayoutField] })
  const block = snapshot(state.field(paragraphLayoutField)).blocks.at(-1)
  check(`${JSON.stringify(doc)} ${prose ? '按正文' : '按列表'}`, block.prose, prose)
}

let withMath = EditorState.create({ doc: '前段正文没有公式\n\n$$\nx^2\n$$\n\n后段正文', extensions: [language, paragraphLayoutField] })
mathScans = 0
withMath = withMath.update({ changes: { from: 2, insert: '字' } }).state
check('公式之外的普通文字编辑只映射保护区', mathScans, 0)
equivalent(withMath, '公式保护区映射')

for (const fixture of ['前段正文\n\n后段正文', '前段正文\n\n$$\nx^2\n$$\n\n后段正文']) {
  const state = EditorState.create({ doc: fixture, extensions: [language, paragraphLayoutField] })
  const tr = state.update({ changes: { from: 2, insert: '字' }, filter: false }), doc = tr.newDoc
  const toString = Text.prototype.toString
  let reads = 0
  Text.prototype.toString = function () {
    if (this === doc || this === state.doc) reads++
    return toString.call(this)
  }
  try { tr.state.field(paragraphLayoutField) } finally { Text.prototype.toString = toString }
  check('普通正文编辑不拼接全文：' + (fixture.includes('$') ? '含公式' : '无公式'), reads, 0)
  equivalent(tr.state, '不拼接全文的增量结果')
}

// 确认懒解析确实推进了树，而不是只发一个无效刷新事务。
let partial = EditorState.create({ doc: ('正文 **加粗**\n\n## 标题\n\n').repeat(5000), extensions: [language, paragraphLayoutField] })
const previousTree = syntaxTree(partial)
ensureSyntaxTree(partial, partial.doc.length, 5000)
partial = partial.update({}).state
check('无文档变更的解析推进实际更换语法树', syntaxTree(partial) !== previousTree)
equivalent(partial, '后台解析推进')
check('后台解析推进与全量对拍', true)
const retainedLayout = partial.field(paragraphLayoutField)
partial = partial.update({ effects: refresh.of(null) }).state
equivalent(partial, '刷新效果')
check('同树刷新直接复用整份布局', partial.field(paragraphLayoutField) === retainedLayout)
const wrapperCompartment = new Compartment()
let wrappedTable = EditorState.create({ doc: '编辑这里\n\n前文\n\n| 甲 | 乙 |\n| --- | --- |\n| 值 | 数 |',
  extensions: [language, paragraphLayoutField, wrapperCompartment.of([])] })
const tableSpace = state => {
  const decorations = state.field(paragraphLayoutField).decorations
  for (const cursor = decorations.iter(); cursor.value; cursor.next()) {
    if (cursor.value.spec.widget?.constructor.name === 'BlockSpace') return cursor.value
  }
}
const tableNode = syntaxTree(wrappedTable).topNode.lastChild
const wrapperAt = (from, to) => BlockWrapper.set([BlockWrapper.create({ tagName: 'div' }).range(from, to)])
const wrapper = wrapperAt(tableNode.from, tableNode.to)
wrappedTable = wrappedTable.update({ effects: wrapperCompartment.reconfigure(EditorView.blockWrappers.of(wrapper)) }).state
check('加入行包装后留白保持独立', tableSpace(wrappedTable).spec.block)
equivalent(wrappedTable, '加入行包装')
const originalSpace = tableSpace(wrappedTable)
wrappedTable = wrappedTable.update({
  changes: { from: 2, insert: '字' },
  effects: wrapperCompartment.reconfigure(EditorView.blockWrappers.of(wrapperAt(tableNode.from + 1, tableNode.to + 1))),
}).state
check('正文编辑平移行包装时复用表格留白', tableSpace(wrappedTable) === originalSpace)
equivalent(wrappedTable, '平移行包装')
wrappedTable = wrappedTable.update({ effects: wrapperCompartment.reconfigure(
  EditorView.blockWrappers.of(wrapperAt(0, wrappedTable.doc.line(2).from))) }).state
check('行包装数量相同但换了范围，仍重新计算表格留白', !tableSpace(wrappedTable).spec.block)
equivalent(wrappedTable, '行包装移动到别的块')
wrappedTable = wrappedTable.update({ effects: wrapperCompartment.reconfigure(
  EditorView.blockWrappers.of(wrapperAt(tableNode.from + 1, tableNode.to + 1))) }).state
wrappedTable = wrappedTable.update({ effects: wrapperCompartment.reconfigure([]) }).state
check('撤去行包装后恢复共用行盒', !tableSpace(wrappedTable).spec.block)
equivalent(wrappedTable, '撤去行包装')

// 普通编辑的过滤器直接复用事务，不应把已经求值的状态再构建一次。
let stateUpdates = 0
const counter = StateField.define({ create: () => 0, update: value => { stateUpdates++; return value + 1 } })
let ordinary = EditorState.create({ doc: '前段正文\n\n后段正文', selection: { anchor: 2 },
  extensions: [language, paragraphLayoutField, visibleSelection, counter] })
for (const spec of [
  { changes: { from: 2, insert: '字' }, selection: { anchor: 3 }, userEvent: 'input.type' },
  { changes: { from: 2, to: 3 }, selection: { anchor: 2 }, userEvent: 'delete.backward' },
]) {
  stateUpdates = 0
  ordinary = ordinary.update(spec).state
  check('普通正文事务只更新一次状态 ' + spec.userEvent, stateUpdates, 1)
}

// 直接交互的选区也和旧的全量过滤规则对拍。
for (const fixture of fixtures) {
  const state = EditorState.create({ doc: fixture, extensions: [language, paragraphLayoutField, visibleSelection] })
  for (let step = 0; step < 120; step++) {
    const from = random(fixture.length + 1), to = Math.min(fixture.length, from + random(6))
    const insert = ['', '字', '\n', '\n\n', ' '][random(5)]
    const head = from + insert.length
    const event = step % 2 ? 'input.type' : 'delete.backward'
    const spec = { changes: { from, to, insert }, selection: { anchor: head }, userEvent: event }
    const unfiltered = state.update({ ...spec, filter: false })
    const full = snapshot(buildLayout(unfiltered.state))
    const gap = full.cursorRanges.find(item => head > item.from && head < item.to)
    const before = unfiltered.changes.mapPos(state.selection.main.head)
    const backward = unfiltered.docChanged ? head < before || head === before && event === 'delete.backward'
      : full.gaps.some(item => head > item.from && head <= item.to)
    const expected = gap ? [backward ? gap.from : gap.to, backward ? -1 : 1] : [head, 0]
    const actual = state.update(spec).state.selection.main
    assert.deepEqual([actual.head, actual.assoc], expected, JSON.stringify({ fixture, spec, full }))
  }
}
check('编辑选区与全量过滤对拍：840 次', true)

if (process.argv.includes('--state-only')) {
  console.log(`段落状态对拍通过：${count} 项。`)
  process.exit(0)
}

const { dir, udd } = verifyWorkdir('paragraph-layout')
const fixture = join(dir, '段落排版.md')
writeFileSync(fixture, '# 段落排版\n\n测试正文。\n')
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
const app = spawn(join(ROOT, 'node_modules/.bin/electron'), [
  join(ROOT, 'scripts/offscreen-window.cjs'), fixture, `--user-data-dir=${udd}`,
  '--remote-debugging-port=0',
], { cwd: ROOT, env, stdio: 'ignore' })
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
let socket

async function connect() {
  const port = await waitForDebugPort(udd, app)
  let page
  for (let i = 0; i < 120 && !page; i++) {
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
  socket.addEventListener('close', () => {
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(new Error('验证窗口已关闭')) }
    pending.clear()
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
  await send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 1400, deviceScaleFactor: 1, mobile: false })
  await evaluate("window.v=document.querySelector('.cm-content').cmTile.root.view;void 0")
  check('打开未编辑文件逐字保真', readFileSync(fixture, 'utf8'), '# 段落排版\n\n测试正文。\n')
  const reset = async (doc, head = 0) => {
    await evaluate(`v.setState(v.state.constructor.create({doc:${JSON.stringify(doc)},selection:{anchor:${head}},extensions:v.state.config.base}));v.focus()`)
    await sleep(60)
  }
  const text = () => evaluate('v.state.doc.toString()')
  const head = () => evaluate('v.state.selection.main.head')
  const at = pos => evaluate(`v.dispatch({selection:{anchor:${pos}}});v.focus()`)
  const key = async (key, code = key, modifiers = 0) => {
    const windowsVirtualKeyCode = { Enter: 13, Backspace: 8, Delete: 46, End: 35, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, KeyZ: 90 }[code]
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, modifiers, windowsVirtualKeyCode })
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, modifiers, windowsVirtualKeyCode })
    await sleep(30)
  }
  // 竖线标记光标。每行依次为初始状态、回车、两次回车、回车后退格。
  const paragraphCases = [
    ['1111|\n2222', '1111\n\n|2222', '1111\n\n\n\n|2222', '1111|2222'],
    ['11|11\n2222', '11\n\n|11\n2222', '11\n\n\n\n|11\n2222', '11|11\n2222'],
    ['1111\n|2222', '1111\n\n|2222', '1111\n\n\n\n|2222', '1111|2222'],
    ['> 1111|\n> 2222', '> 1111\n>\n> |2222', '> 1111\n>\n> \n>\n> |2222', '> 1111|2222'],
    ['> 11|11\n> 2222', '> 11\n>\n> |11\n> 2222', '> 11\n>\n> \n>\n> |11\n> 2222', '> 11|11\n> 2222'],
    ['> 1111\n> |2222', '> 1111\n>\n> |2222', '> 1111\n>\n> \n>\n> |2222', '> 1111|2222'],
    ['> 1111\n> 2222|', '> 1111\n> 2222\n>\n> |', '> 1111\n> 2222\n\n|'],
    ['> > 1111|\n> > 2222', '> > 1111\n> >\n> > |2222', '> > 1111\n> >\n> > \n> >\n> > |2222', '> > 1111|2222'],
    ['> > 11|11\n> > 2222', '> > 11\n> >\n> > |11\n> > 2222', '> > 11\n> >\n> > \n> >\n> > |11\n> > 2222', '> > 11|11\n> > 2222'],
    ['> > 1111\n> > |2222', '> > 1111\n> >\n> > |2222', '> > 1111\n> >\n> > \n> >\n> > |2222', '> > 1111|2222'],
    ['> 0000\n>\n> > 1111|\n> > 2222', '> 0000\n>\n> > 1111\n> >\n> > |2222', '> 0000\n>\n> > 1111\n> >\n> > \n> >\n> > |2222', '> 0000\n>\n> > 1111|2222'],
    ['> 0000\n>\n> > 11|11\n> > 2222', '> 0000\n>\n> > 11\n> >\n> > |11\n> > 2222', '> 0000\n>\n> > 11\n> >\n> > \n> >\n> > |11\n> > 2222', '> 0000\n>\n> > 11|11\n> > 2222'],
    ['> 0000\n>\n> > 1111\n> > |2222', '> 0000\n>\n> > 1111\n> >\n> > |2222', '> 0000\n>\n> > 1111\n> >\n> > \n> >\n> > |2222', '> 0000\n>\n> > 1111|2222'],
    ['- 0000\n\n  > 1111|\n  > 2222', '- 0000\n\n  > 1111\n  >\n  > |2222', '- 0000\n\n  > 1111\n  >\n  > \n  >\n  > |2222', '- 0000\n\n  > 1111|2222'],
    ['- 0000\n\n  > 11|11\n  > 2222', '- 0000\n\n  > 11\n  >\n  > |11\n  > 2222', '- 0000\n\n  > 11\n  >\n  > \n  >\n  > |11\n  > 2222', '- 0000\n\n  > 11|11\n  > 2222'],
    ['- 0000\n\n  > 1111\n  > |2222', '- 0000\n\n  > 1111\n  >\n  > |2222', '- 0000\n\n  > 1111\n  >\n  > \n  >\n  > |2222', '- 0000\n\n  > 1111|2222'],
    ['1111|\n\n2222', '1111\n\n|\n\n2222', '1111\n\n\n\n|\n\n2222', '1111|\n\n2222'],
    ['> 1111|\n>\n> 2222', '> 1111\n>\n> |\n>\n> 2222', '> 1111\n\n|\n\n> 2222', '> 1111|\n>\n> 2222'],
  ]
  const actions = [['Enter'], ['Enter', 'Enter'], ['Enter', 'Backspace']]
  const differences = []
  for (const [before, ...results] of paragraphCases) {
    for (const [index, expected] of results.entries()) {
      await reset(before.replace('|', ''), before.indexOf('|'))
      for (const code of actions[index]) await key(code)
      const doc = await text()
      const pos = await head()
      const actual = doc.slice(0, pos) + '|' + doc.slice(pos)
      if (actual !== expected) differences.push({ before, keys: actions[index], expected, actual })
    }
  }
  console.log('段落拆分与合并', paragraphCases.reduce((sum, row) => sum + row.length - 1, 0), '项，差异', differences.length)
  check('段落拆分与合并的原文和光标', differences, [])

  for (const continuation of ['乙', '> 乙']) {
    await reset('> > 甲\n' + continuation, 5)
    await key('Enter')
    check('拆开懒续行保留引用层级 ' + continuation, [await text(), await head()], ['> > 甲\n> >\n> > 乙', 14])
  }

  const metrics = () => evaluate(`[...v.contentDOM.querySelectorAll(':scope > .cm-line')].map(el=>{
    const rect=el.getBoundingClientRect(),s=getComputedStyle(el);
    return {text:el.textContent,top:rect.top+parseFloat(s.paddingTop),
      bottom:rect.bottom-parseFloat(s.paddingBottom)-parseFloat(s.borderBottomWidth),height:rect.height,
      blank:el.textContent.trim()===''}
  })`)
  for (const backward of [true, false]) {
    await reset('a\nx\n\nb', backward ? 3 : 2)
    await key(backward ? 'Backspace' : 'Delete')
    const name = backward ? '退格' : '向前删除'
    check(name + ' 删除末字保留分隔字节', await text(), 'a\n\n\nb')
    check(name + ' 空段收起后光标方向及关联正确',
      await evaluate('[v.state.selection.main.head,v.state.selection.main.assoc]'), backward ? [1,-1] : [4,1])
    await send('Input.insertText', { text: 'Z' })
    check(name + ' 后继续输入留在正确段落', await text(), backward ? 'aZ\n\n\nb' : 'a\n\n\nZb')
  }
  // 分隔画在上一段的行尾：落到行尾的移动（End、越过行尾的上下移、点击行尾右侧）都要留在本段。
  for (const [name, doc, expected] of [
    ['正文后接正文', '甲段\n\n乙段', '甲段Z\n\n乙段'],
    ['正文后接标题', '甲段\n\n## 乙标题', '甲段Z\n\n## 乙标题'],
    ['两个空行', '甲段\n\n\n乙段', '甲段Z\n\n\n乙段'],
    ['文末空段之前', '甲段\n\n', '甲段Z\n\n'],
  ]) {
    await reset(doc, 0)
    await key('End')
    await send('Input.insertText', { text: 'Z' })
    check('End 后输入留在本段：' + name, await text(), expected)
  }
  await reset('上一行比较长的文字\n甲\n\n乙段', 9)
  await key('ArrowDown')
  await send('Input.insertText', { text: 'Z' })
  check('越过行尾的下移留在本段', await text(), '上一行比较长的文字\n甲Z\n\n乙段')
  await reset('甲段\n\n## 标题\n\n乙段', 11)
  await key('ArrowUp')
  await send('Input.insertText', { text: 'Z' })
  check('从行首上移进标题行不跳过标题', await text(), '甲段\n\n## Z标题\n\n乙段')
  await reset('甲段\n\n## 标题\n\n乙段', 7)
  await key('ArrowDown')
  check('标题下移照常到下一段', await head(), 11)
  // 只有隐藏 # 的标题，区间两端在同一行，不算跳过了一行
  await reset('\n## 乙', 0)
  await key('ArrowDown')
  await send('Input.insertText', { text: 'Z' })
  check('空行下移进标题输入落在标题文字', await text(), '\n## Z乙')
  await reset('---\na: 1\n---\n\n## 乙', 13)
  await key('ArrowDown')
  await send('Input.insertText', { text: 'Z' })
  check('属性区后空行下移进标题输入落在标题文字', await text(), '---\na: 1\n---\n\n## Z乙')
  // 跨过分隔的上下移要记住目标列，连续移动不往行首漂
  await reset('1234567890\n甲\n\n1234567890', 9)
  await key('ArrowDown')
  await key('ArrowDown')
  await send('Input.insertText', { text: 'Z' })
  check('连续下移经过短行保持目标列', await text(), '1234567890\n甲\n\n123456789Z0')
  await reset('1234567890\n\n甲\n\n1234567890', 24)
  await key('ArrowUp')
  await key('ArrowUp')
  await send('Input.insertText', { text: 'Z' })
  check('连续上移经过短行保持目标列', await text(), '123456789Z0\n\n甲\n\n1234567890')
  await reset('甲段\n\n乙段', 0)
  const beyondEnd = await evaluate(`(()=>{
    const line=[...v.contentDOM.children].find(el=>el.textContent==='甲段'),r=line.getBoundingClientRect(),c=v.contentDOM.getBoundingClientRect();
    return {x:c.right-4,y:(r.top+r.bottom)/2}
  })()`)
  for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, ...beyondEnd, button: 'left', clickCount: 1 })
  await send('Input.insertText', { text: 'Z' })
  check('点击行尾右侧后输入留在本段', await text(), '甲段Z\n\n乙段')
  await reset('甲段\n\n乙段', 0)
  const intoNext = await evaluate(`(()=>{
    const r=[...v.contentDOM.children].find(el=>el.textContent==='乙段').getBoundingClientRect();
    return {x:r.left+1,y:(r.top+r.bottom)/2}
  })()`)
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...beyondEnd, button: 'left', clickCount: 1 })
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...intoNext, button: 'left', buttons: 1 })
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...intoNext, button: 'left', clickCount: 1 })
  check('从行尾右侧拖进下一段从行尾起选', await evaluate('[v.state.selection.main.anchor,v.state.selection.main.head]'), [2, 4])
  const spacingDoc = '第一段\n\n第二段\n\n## 二级\n\n二级正文\n\n### 三级\n\n三级正文\n\n#### 四级\n\n四级正文'
  for (const theme of ['light', 'dark', 'elegant', 'sepia', 'notion', 'bear', 'writer', 'solarized-dark', 'nord', 'gruvbox', 'dracula', 'midnight']) {
    await evaluate(`document.body.className='theme-${theme}'`)
    await reset(spacingDoc)
    const rows = await metrics()
    const font = await evaluate("parseFloat(getComputedStyle(v.contentDOM).fontSize)")
    const gapBefore = value => {
      const i = rows.findIndex(row => row.text === value)
      assert.ok(i > 0, value + ' 未找到，当前行：' + JSON.stringify(rows))
      return rows[i].top - rows[i - 1].bottom
    }
    const close = (actual, factor) => Math.abs(actual - factor * font) < 1.1
    check(theme + ' 正文段距', close(gapBefore('第二段'), 0.5))
    check(theme + ' 标题上方层级', close(gapBefore('二级'), 1.875) && close(gapBefore('三级'), 1.25) && close(gapBefore('四级'), 1))
    check(theme + ' 标题下方', close(gapBefore('三级正文'), 0.625) && close(gapBefore('四级正文'), 0.5))
    check(theme + ' 原文未改', await text(), spacingDoc)
  }
  // 代码块的深色底从所在容器的正文列画起；一个制表符和两个空格对齐；
  // 容器是引用时，代码行和块间留白上的竖线与同一引用的正文行重合。
  const codeBoxCases = [
    ['顶层', '参照\n\n```\n\tT\n  T\n```'],
    ['列表一层', '- 参照\n\n  ```\n  \tT\n    T\n  ```'],
    ['列表二层', '- 一\n  - 参照\n\n    ```\n    \tT\n      T\n    ```'],
    ['列表三层', '1. 一\n   - 二\n     - 参照\n\n       ```\n       \tT\n         T\n       ```'],
    ['两位序号', '9. 九\n10. 参照\n\n    ```\n    \tT\n      T\n    ```'],
    ['以围栏开头的项', '- 参照\n- ```\n  \tT\n    T\n  ```'],
    ['引用', '> 参照\n>\n> ```\n> \tT\n>   T\n> ```'],
    ['引用里的列表', '> - 参照\n>\n>   ```\n>   \tT\n>     T\n>   ```'],
    ['列表里的引用', '- 一\n\n  > 参照\n  >\n  > ```\n  > \tT\n  >   T\n  > ```'],
    ['两层引用里的二层列表', '> > - 一\n> >   - 参照\n> >\n> >     ```\n> >     \tT\n> >       T\n> >     ```'],
    ['二层列表里的两层引用', '- 一\n  - 二\n\n    > > 参照\n    > >\n    > > ```\n    > > \tT\n    > >   T\n    > > ```'],
  ]
  for (const theme of ['light', 'dark', 'elegant', 'sepia', 'notion', 'bear', 'writer', 'solarized-dark', 'nord', 'gruvbox', 'dracula', 'midnight']) {
    await evaluate(`document.body.className='theme-${theme}'`)
    for (const [name, doc] of codeBoxCases) {
      await reset(doc)
      const m = await evaluate(`(() => {
        const charLeft = (el, re) => {
          const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT), range = document.createRange()
          for (let n; (n = walk.nextNode());) {
            const i = n.textContent.search(re)
            if (i >= 0) { range.setStart(n, i); range.setEnd(n, i + 1); return range.getBoundingClientRect().left }
          }
          return null
        }
        const lines = [...v.contentDOM.querySelectorAll(':scope > .cm-line')]
        const ref = lines.find(el => el.textContent.includes('参照'))
        const code = lines.filter(el => el.classList.contains('cm-md-codeblock') && el.textContent.includes('T'))
        const box = getComputedStyle(code[0], '::after')
        const bands = el => { const s = getComputedStyle(el, '::before'); return (s.backgroundPosition + ' ' + s.backgroundSize).match(/-?[\\d.]+(?=px)/g)?.map(Number) ?? [] }
        const quoted = ref.classList.contains('cm-md-blockquote')
        return {
          refLeft: charLeft(ref, /参/),
          boxLeft: code[0].getBoundingClientRect().left + parseFloat(getComputedStyle(code[0]).borderLeftWidth) + parseFloat(box.left),
          textLeft: code.map(el => charLeft(el, /T/)),
          inset: parseFloat(getComputedStyle(code[0]).paddingLeft) - parseFloat(box.left),
          codeFont: parseFloat(getComputedStyle(code[0]).fontSize),
          quoted,
          refBands: quoted ? bands(ref) : [],
          otherBands: quoted ? [...code, ...v.contentDOM.querySelectorAll('.cm-md-block-space.cm-md-blockquote')].map(bands) : [],
          text: v.state.doc.toString(),
        }
      })()`)
      const near = (a, b, tolerance = 1) => Math.abs(a - b) <= tolerance
      check(`${theme} 代码底色与正文列对齐：${name}`, near(m.boxLeft, m.refLeft, 1.5) || `底色 ${m.boxLeft} 正文 ${m.refLeft}`)
      check(`${theme} 代码文字在底色内留一格：${name}`, near(m.inset, m.codeFont, 0.5) || `内边距 ${m.inset} 字号 ${m.codeFont}`)
      check(`${theme} 制表符与两个空格对齐：${name}`, near(m.textLeft[0], m.textLeft[1]) || JSON.stringify(m.textLeft))
      if (m.quoted) {
        check(`${theme} 代码行与留白的竖线和正文行重合：${name}`,
          m.otherBands.every(b => b.length === m.refBands.length && b.every((x, i) => near(x, m.refBands[i], 0.5))) || JSON.stringify([m.refBands, m.otherBands]))
      }
      check(`${theme} 原文未改：${name}`, m.text, doc)
    }
  }

  // 列表里的引用：竖线左边是列表缩进，不铺引用底色；竖线右边照常有底色，竖线从上到下不断。
  // 外面再包一层引用时，整行本来就在外层引用里，左边该有底色。按屏幕像素取色。
  const quoteFillCases = [
    ['段落与空引用行', '- 一\n\n  > 参照\n  >\n  > 第二段', false],
    ['代码块', '- 一\n\n  > 参照\n  >\n  > ```\n  > \tcode\n  > ```', false],
    ['表格', '- 一\n\n  > 参照\n  >\n  > | a | b |\n  > |---|---|\n  > | 1 | 2 |', false],
    ['二层列表里的两层引用', '- 一\n  - 二\n\n    > > 参照\n    > >\n    > > ```\n    > > c\n    > > ```', false],
    ['二层列表里两层引用的表格', '- 一\n  - 二\n\n    > > 参照\n    > >\n    > > | a | b |\n    > > |---|---|\n    > > | 1 | 2 |', false],
    ['引用里的列表里的引用', '> - 一\n>\n>   > 参照\n>   >\n>   > 第二段', true],
  ]
  const pixels = async () => {
    const { data } = await send('Page.captureScreenshot', { format: 'png' })
    await evaluate(`(async () => {
      const img = new Image(); img.src = 'data:image/png;base64,${data}'; await img.decode()
      const c = document.createElement('canvas'); c.width = img.width; c.height = img.height
      const g = c.getContext('2d'); g.drawImage(img, 0, 0)
      window.__px = (x, y) => [...g.getImageData(Math.round(x), Math.round(y), 1, 1).data.slice(0, 3)]
    })()`)
  }
  const same = (a, b, tolerance = 3) => a.every((c, i) => Math.abs(c - b[i]) <= tolerance)
  for (const theme of ['elegant', 'sepia', 'light', 'writer']) {
    await evaluate(`document.body.className='theme-${theme}'`)
    for (const [name, body, outerQuote] of quoteFillCases) {
      const doc = '外\n\n> 顶\n\n' + body
      await reset(doc)
      await sleep(100)
      const rows = await evaluate(`(() => {
        const lines = [...v.contentDOM.querySelectorAll(':scope > *')]
        const ref = lines.find(el => el.textContent.includes('参照'))
        const walk = document.createTreeWalker(ref, NodeFilter.SHOW_TEXT), range = document.createRange()
        let textLeft = null
        for (let n; (n = walk.nextNode());) { const i = n.textContent.indexOf('参'); if (i >= 0) { range.setStart(n, i); range.setEnd(n, i + 1); textLeft = range.getBoundingClientRect().left; break } }
        const mid = el => { const r = el.getBoundingClientRect(); return r.top + r.height / 2 }
        const top = lines.find(el => el.textContent.includes('顶'))
        const outer = lines.find(el => el.textContent === '外')
        const start = lines.indexOf(ref)
        return {
          textLeft, refY: mid(ref),
          page: [outer.getBoundingClientRect().right - 3, mid(outer)],
          quote: [top.getBoundingClientRect().left + parseFloat(getComputedStyle(top).borderLeftWidth) + 6, mid(top)],
          rows: lines.slice(start).filter(el => el.classList.contains('cm-md-blockquote') && el.getBoundingClientRect().height >= 4).flatMap(el => {
            const r = el.getBoundingClientRect(), x = r.left + parseFloat(getComputedStyle(el).borderLeftWidth) + 3
            const label = el.textContent.slice(0, 12) || '留白'
            const ys = el.classList.contains('cm-md-table-widget') ? [...el.querySelectorAll('.cm-md-table-row')].map(mid) : [mid(el)]
            return ys.map((y, i) => ({ label: ys.length > 1 ? label + ' 第' + (i + 1) + '行' : label, x, y }))
          }),
        }
      })()`)
      await pixels()
      const at = (x, y) => evaluate(`__px(${x}, ${y})`)
      const page = await at(...rows.page), quote = await at(...rows.quote)
      // 从正文往左扫，第一处明显不同于底色的就是最内层竖线。
      let barX = null, bar = null
      for (let x = Math.round(rows.textLeft) - 1; x > rows.textLeft - 48; x--) {
        const color = await at(x, rows.refY)
        if (!same(color, quote, 20)) { barX = x - 1; bar = await at(barX, rows.refY); break }
      }
      check(`${theme} 找到引用竖线：${name}`, barX !== null)
      check(`${theme} 引用行数：${name}`, rows.rows.length >= 2 || rows.rows.length)
      for (const row of rows.rows) {
        const left = await at(row.x, row.y), right = await at(rows.textLeft - 6, row.y), line = await at(barX, row.y)
        check(`${theme} 竖线左边${outerQuote ? '是外层引用底色' : '不铺引用底色'}：${name} ${row.label}`, same(left, outerQuote ? quote : page) || JSON.stringify({ left, page, quote }))
        check(`${theme} 竖线右边有引用底色：${name} ${row.label}`, same(right, quote) || JSON.stringify({ right, quote }))
        check(`${theme} 竖线不断：${name} ${row.label}`, same(line, bar, 6) || JSON.stringify({ line, bar }))
      }
      check(`${theme} 原文未改：引用底色 ${name}`, await text(), doc)
    }
  }

  // 表格外框带着所在列表和引用的缩进：任何层级下，表格都和同一位置的正文左对齐。
  const tableIndentCases = [
    ['一层列表', '- 一\n\n  参照\n\n  | a | b |\n  |---|---|\n  | 1 | 2 |'],
    ['二层列表', '- 一\n  - 二\n\n    参照\n\n    | a | b |\n    |---|---|\n    | 1 | 2 |'],
    ['三层有序列表', '1. 一\n   - 二\n     10. 三\n\n         参照\n\n         | a | b |\n         |---|---|\n         | 1 | 2 |'],
    ['二层列表里的引用', '- 一\n  - 二\n\n    > 参照\n    >\n    > | a | b |\n    > |---|---|\n    > | 1 | 2 |'],
    ['引用里的二层列表', '> - 一\n>   - 二\n>\n>     参照\n>\n>     | a | b |\n>     |---|---|\n>     | 1 | 2 |'],
  ]
  for (const theme of ['light', 'dark', 'elegant', 'sepia', 'notion', 'bear', 'writer', 'solarized-dark', 'nord', 'gruvbox', 'dracula', 'midnight']) {
    await evaluate(`document.body.className='theme-${theme}'`)
    for (const [name, doc] of tableIndentCases) {
      await reset(doc)
      const m = await evaluate(`(() => {
        const lines = [...v.contentDOM.querySelectorAll(':scope > *')]
        const contentLeft = el => el.getBoundingClientRect().left + parseFloat(getComputedStyle(el).borderLeftWidth) + parseFloat(getComputedStyle(el).paddingLeft)
        const ref = lines.find(el => el.textContent.includes('参照'))
        const table = v.contentDOM.querySelector('.cm-md-table-widget:has(.cm-md-table-row)')
        return { ref: contentLeft(ref), table: contentLeft(table), cell: table.querySelector('.cm-md-table-row').getBoundingClientRect().left }
      })()`)
      check(`${theme} 表格和同层正文左对齐：${name}`, Math.abs(m.ref - m.table) <= 1 || JSON.stringify(m))
      check(`${theme} 原文未改：表格缩进 ${name}`, await text(), doc)
    }
  }
  await evaluate("document.body.className='theme-elegant'")
  for (let blanks = 0; blanks <= 3; blanks++) {
    const doc = '上文\n' + '\n'.repeat(blanks) + '### 标题\n\n下文'
    await reset(doc)
    const rows = await metrics(), title = rows.find(row => row.text === '标题')
    const distance = title.top - rows[0].bottom
    check(blanks + ' 个空行的可见空段数', rows.filter(row => row.blank).length, blanks === 3 ? 1 : 0)
    check(blanks + ' 个空行的标题距离', blanks === 3 ? distance > 45 : Math.abs(distance - 20) < 1)
  }
  // 不能只断言光标大于某个下限：1em 高的占位仍会通过，却矮于正文的真实字体度量。
  const caretCases = [
    ['elegant', 16, 3, 1], ['elegant', 16, 4, 1],
    ['elegant', 16, 5, 2], ['elegant', 16, 10, 4],
    ['elegant', 24, 3, 1], ['dark', 16, 3, 1],
    ['sepia', 16, 3, 1], ['writer', null, 3, 1],
  ]
  for (const [theme, size, blanks, expected] of caretCases) {
    await evaluate(`document.body.className='theme-${theme}';v.contentDOM.style.removeProperty('--editor-font-size')`)
    if (size) await evaluate(`v.contentDOM.style.setProperty('--editor-font-size','${size}px')`)
    const doc = '上文\n' + '\n'.repeat(blanks) + '下文'
    await reset(doc)
    const result = await evaluate(`(() => {
      const lines=[...v.contentDOM.querySelectorAll(':scope > .cm-line')];
      const caretHeight=el=>{const rect=v.coordsAtPos(v.posAtDOM(el,0));return rect.bottom-rect.top};
      const body=caretHeight(lines[0]);
      return {body,empty:lines.filter(el=>!el.textContent.trim()).map(caretHeight),text:v.state.doc.toString()}
    })()`)
    const label = theme + ' ' + (size ?? '默认') + 'px ' + blanks + ' 个空行'
    check(label + ' 空段数量', result.empty.length, expected)
    check(label + ' 空段光标与正文等高', result.empty.every(height => Math.abs(height - result.body) < 0.5))
    check(label + ' 源码未改', result.text, doc)
  }
  await evaluate("v.contentDOM.style.removeProperty('--editor-font-size');document.body.className='theme-elegant'")
  // 复制范围跨过隐藏的分隔，粘贴和撤销仍以源码字节为准。
  const copiedDoc = '前段\n\n### 标题\n\n正文'
  await reset(copiedDoc)
  await evaluate(`v.dispatch({selection:{anchor:0,head:v.state.doc.length}})`)
  const copied = await evaluate(`(() => {
    const data = new DataTransfer();
    v.contentDOM.dispatchEvent(new ClipboardEvent('copy', {clipboardData:data,bubbles:true,cancelable:true}));
    return data.getData('text/plain');
  })()`)
  check('跨隐藏分隔复制保留源码', copied, copiedDoc)
  const target = '开头\n\n结尾'
  await reset(target, 4)
  await evaluate(`(() => {
    const data = new DataTransfer();data.setData('text/plain',${JSON.stringify(copied)});
    v.contentDOM.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));
  })()`)
  check('跨隐藏分隔粘贴保留源码', await text(), '开头\n\n' + copiedDoc + '结尾')
  await key('z', 'KeyZ', 4)
  check('粘贴一次撤销恢复原文', await text(), target)
  await reset('前段\n\n### 标题\n\n后段')
  await at(2)
  await key('ArrowRight')
  check('右移跨过分隔空行和标题标记', await head(), 8)
  await send('Input.insertText', { text: '导航' })
  check('右移后输入落在标题文字', await text(), '前段\n\n### 导航标题\n\n后段')
  await reset('前段\n\n### 标题\n\n后段', 8)
  await key('ArrowLeft')
  check('左移跨过分隔空行', await head(), 2)
  await at(8)
  await key('ArrowUp')
  check('标题向上直接到正文', await head() <= 2)
  await at(3)
  check('程序定位保留调用方的精确位置', await head(), 3)
  for (const userEvent of ['select.search', 'undo', 'redo', 'input']) {
    await at(8)
    await evaluate(`v.dispatch({selection:{anchor:3},userEvent:${JSON.stringify(userEvent)},scrollIntoView:true})`)
    check(userEvent + ' 定位不被段落过滤器改写', await head(), 3)
  }
  await evaluate(`v.setState(v.state.constructor.create({
    doc:'前段\\n\\n### 标题\\n\\n后段',
    selection:v.state.selection.constructor.create([
      v.state.selection.constructor.cursor(0),v.state.selection.constructor.cursor(10)
    ],1),
    extensions:[v.state.config.base,v.state.constructor.allowMultipleSelections.of(true)]
  }));v.dispatch({selection:v.state.selection.constructor.create([
    v.state.selection.constructor.cursor(3),v.state.selection.constructor.cursor(6)
  ],1),userEvent:'select'});void 0`)
  check('多光标各自保留原始落点和主范围', await evaluate('[...v.state.selection.ranges.map(r=>r.head),v.state.selection.mainIndex]'), [3,6,1])
  await reset('前段\n\n### 标题\n\n后段')
  await evaluate('v.dispatch({selection:{anchor:2,head:9}})')
  check('非空选区保留原始字节范围', await evaluate('[v.state.selection.main.from,v.state.selection.main.to]'), [2, 9])
  await at(0)
  const point = await evaluate(`(()=>{
    const line=[...v.contentDOM.children].find(el=>el.textContent==='标题'),r=line.getBoundingClientRect();
    return {x:r.left+2,y:r.top+parseFloat(getComputedStyle(line).paddingTop)/2}
  })()`)
  for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 })
  await send('Input.insertText', { text: '落点' })
  check('点击标题留白后输入落在标题', (await text()).includes('### 落点标题'))

  await reset('前段\n\n后段', 2)
  await key('Enter')
  const middleCaret = await evaluate('(()=>{const r=v.coordsAtPos(v.state.selection.main.head);return r.bottom-r.top})()')
  check('中间空段光标保持正常高度', middleCaret > 15)
  await send('Input.insertText', { text: '新段' })
  check('Enter 新建段落', await text(), '前段\n\n新段\n\n后段')
  await key('z', 'KeyZ', 4)
  await key('z', 'KeyZ', 4)
  check('撤销回到原始字节', await text(), '前段\n\n后段')
  await key('Z', 'KeyZ', 12)
  await key('Z', 'KeyZ', 12)
  check('重做恢复新段落', await text(), '前段\n\n新段\n\n后段')
  // 屏幕上是普通文字的伪列表，回车新起一段；真列表回车续项。
  for (const [doc, expected] of [
    ['说明\n\n-\t', '说明\n\n-\t\n\n'],
    ['1.\t', '1.\t\n\n'],
    ['说明\n\n-', '说明\n\n-\n\n'],
    ['说明\n\n- 甲', '说明\n\n- 甲\n- '],
    ['-\tx\n  - 子项', '-\tx\n  - 子项\n  - '],
    ['测试\n1. ', '测试\n1. \n2. '],
  ]) {
    await reset(doc, doc.length)
    await key('Enter')
    check('回车 ' + JSON.stringify(doc), await text(), expected)
  }
  await reset('前段', 2)
  await key('Enter')
  check('文末 Enter 只有一个可见空段', (await metrics()).filter(row => row.blank).length, 1)
  const caret = await evaluate('(()=>{const r=v.coordsAtPos(v.state.selection.main.head);return {top:r.top,bottom:r.bottom}})()')
  check('文末空段光标有正常高度', caret.bottom - caret.top > 15)
  await send('Input.insertText', { text: '尾段' })
  check('文末空段可输入', await text(), '前段\n\n尾段')
  await reset('前段', 2)
  for (let i = 0; i < 3; i++) await key('Enter')
  check('连续三次 Enter 保留三个空段', (await metrics()).filter(row => row.blank).length, 3)
  await send('Input.insertText', { text: '末段' })
  check('连续空段中输入保留换行位置', await text(), '前段' + '\n'.repeat(6) + '末段')
  await reset('')
  await key('Enter')
  check('空文档回车只新增一行', (await metrics()).filter(row => row.blank).length, 2)
  await reset('### 标题', 4)
  await key('Enter')
  check('标题开头回车保留标题', await text(), '\n\n### 标题')
  check('标题开头回车只新增一个空段', (await metrics()).filter(row => row.blank).length, 1)
  await reset('前段', 2)
  await key('Enter', 'Enter', 8)
  await send('Input.insertText', { text: '换行' })
  check('Shift+Enter 仅段内换行', await text(), '前段\n换行')
  await reset('前段\n\n后段', 4)
  await key('Backspace')
  check('Backspace 一次合并正文', await text(), '前段后段')
  await reset('前段\n\n后段', 2)
  await key('Delete')
  check('Delete 一次合并正文', await text(), '前段后段')
  await reset('前段\n\n### 标题', 8)
  await key('Backspace')
  check('标题开头先退成正文', await text(), '前段\n\n标题')
  await reset('前段\n\n### 标题', 2)
  await key('Delete')
  check('向前合并不泄露标题标记', await text(), '前段标题')
  await reset('中文', 2)
  await send('Input.imeSetComposition', { text: '拼', selectionStart: 1, selectionEnd: 1 })
  await send('Input.insertText', { text: '拼音' })
  check('中文组合输入', await text(), '中文拼音')
  const fence = String.fromCharCode(96).repeat(3)
  const codeDoc = fence + 'text\n代码甲\n\n代码乙\n' + fence
  await reset(codeDoc, codeDoc.indexOf('代码甲') + 3)
  await key('Enter')
  check('代码块 Enter 保持单换行', await text(), codeDoc.replace('代码甲', '代码甲\n'))
  check('代码内部空行保留', (await metrics()).some(row => row.blank))
  await reset('- 第一项', 5)
  await key('Enter')
  check('列表 Enter 照常续项', await text(), '- 第一项\n- ')
  const math = '$$\na\n\nb\n$$'
  await reset(math, 4)
  await key('Enter')
  check('块公式内部不插段落分隔', await text(), math.slice(0, 4) + '\n' + math.slice(4))
  const full = '---\ntitle: 保真\n\n---\n\n# 标题\n\n正文\n\n\n\n下一段\n'
  await reset(full)
  await evaluate("document.getElementById('source-toggle-btn').click()")
  await sleep(80)
  check('源码模式逐字保留空行', await evaluate("document.getElementById('source-editor').value"), full)
  await evaluate("document.getElementById('source-toggle-btn').click()")
  await sleep(80)
  check('模式往返逐字保真', await text(), full)

  // 留白不能让相邻表格的实测高度在正文编辑时退回估算值。
  const heightDoc = '前文\n\n| 甲 | 乙 |\n| --- | --- |\n' + '| 值 | 数 |\n'.repeat(25) + '\n后文'
  await reset(heightDoc, 1)
  await evaluate("window.tableHeight=v.lineBlockAt(v.state.doc.toString().indexOf('|')).height")
  const retainedHeight = await evaluate(`(() => {
    v.dispatch({ changes: { from: 1, insert: '字' }, selection: { anchor: 2 }, userEvent: 'input.type' })
    return Math.abs(v.lineBlockAt(v.state.doc.toString().indexOf('|')).height-tableHeight)<1
  })()`)
  check('正文编辑保留相邻表格实测行高', retainedHeight)

  const tableDoc = '前文\n\n| 甲 | 乙 |\n| --- | --- |\n| 值 | 数 |\n\n后文'
  await reset(tableDoc, 1)
  await send('Input.insertText', { text: '字' })
  await evaluate("window.savedTable=[...v.contentDOM.querySelectorAll('.cm-md-table-widget')].find(el=>el.querySelector('th,[role=columnheader]'));void 0")
  const headerPoint = await evaluate("(()=>{const r=savedTable.querySelector('th,[role=columnheader]').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()")
  for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, ...headerPoint, button: 'left', clickCount: 1 })
  const tableHead = await head()
  check('正文位移后点击表头落到当前源码', tableHead >= tableDoc.indexOf('|') + 1 && tableHead <= tableDoc.indexOf('\n| ---') + 1)

  // 与复杂块相邻的分隔会收起，但块内部的结构、源码和光标不动。
  for (const block of ['> 引用甲\n>\n> 引用乙', '- 列表甲\n\n- 列表乙', codeDoc, '| 甲 |\n| --- |\n| 乙 |', '<div>HTML</div>']) {
    const doc = '### 节名\n\n' + block + '\n\n末段'
    await reset(doc)
    check('复杂块边界不改原文 ' + block.slice(0, 12), await text(), doc)
    check('复杂块边界有排版间距 ' + block.slice(0, 12), await evaluate("!!v.contentDOM.querySelector('.cm-md-block-space')"))
  }
  // 引用、列表内部的块之间和顶层一样只靠排版分隔：分隔行不占一行，下一段有段距；紧凑列表不加。
  const rowsOf = async doc => { await reset(doc, doc.length); await at(0); await sleep(60); return metrics() }
  for (const [name, doc, a, b] of [
    ['引用两段', '> 甲\n>\n> 乙', '甲', '乙'],
    ['列表项两段', '- 甲\n\n  乙', '甲', '乙'],
    ['松散列表', '- 甲\n\n- 乙', '甲', '乙'],
    ['引用里的松散列表', '> - 甲\n>\n> - 乙', '甲', '乙'],
    ['引用里表格后接段落', '> | A |\n> | --- |\n> | x |\n>\n> 乙', 'x', '乙'],
  ]) {
    const rows = await rowsOf(doc)
    // 表格画成块部件，不在 .cm-line 里，按表格本身的下沿量。
    const upper = rows.find(row => row.text.includes(a))
      ?? await evaluate("(()=>{const r=v.contentDOM.querySelector('.cm-md-table-widget:has(.cm-md-table-row)').getBoundingClientRect();return {bottom:r.bottom}})()")
    const lower = rows.find(row => row.text.includes(b))
    check(name + '：分隔行不占一行', rows.filter(row => row.blank).length, 0)
    const space = lower.top - upper.bottom
    check(`${name}：下一段带段距（${space.toFixed(1)}px）`, space > 4 && space < 20)
  }
  {
    const rows = await rowsOf('- 甲\n- 乙')
    check('紧凑列表不加段距', Math.abs(rows[1].top - rows[0].bottom) < 1)
  }
  check('引用多段导出仍是两段', (await (async () => { await reset('> 甲\n>\n> 乙'); return evaluate('window.__colamdExportDocumentHTML()') })()).includes('<blockquote><p>甲</p><p>乙</p></blockquote>'))
  // 引用里回车新起一段，列表里回车新起一项；空段上回车退出引用。
  const typeIn = textValue => send('Input.insertText', { text: textValue })
  for (const [name, doc, caret, keys, expected] of [
    ['引用中段回车新起一段', '> 甲\n>\n> 乙', 3, 1, '> 甲\n>\n> 新\n>\n> 乙'],
    ['引用末段回车新起一段', '> 甲', 3, 1, '> 甲\n>\n> 新'],
    ['引用段中回车拆成两段', '> 甲乙', 3, 1, '> 甲\n>\n> 新乙'],
    ['引用空段回车退出引用', '> 甲', 3, 2, '> 甲\n\n新'],
    ['引用中间空段回车拆开引用', '> 甲\n>\n> 乙', 3, 2, '> 甲\n\n新\n\n> 乙'],
    ['紧接下一项的续段一次回车新起空项', '- 甲\n\n  续段\n- 乙', 9, 1, '- 甲\n\n  续段\n\n- 新\n- 乙'],
    ['紧接下一项的续行一次回车新起空项', '- 甲\n  续行\n- 乙', 8, 1, '- 甲\n  续行\n- 新\n- 乙'],
    ['列表项续段回车新起一项', '- 甲\n\n  乙', 8, 1, '- 甲\n\n  乙\n\n- 新'],
  ]) {
    await reset(doc, caret)
    for (let i = 0; i < keys; i++) await key('Enter')
    // 段中回车是把后半段带到新段，光标所在行有字，不会有空段。
    const rows = await metrics(), split = doc.slice(caret).trim() !== '' && !doc.slice(caret).startsWith('\n')
    if (doc.startsWith('- ')) {
      const pos = expected.indexOf('新')
      check(name + '：光标在可见的新项里', [await head(), await evaluate(`v.coordsAtPos(${pos}).top > v.coordsAtPos(${caret}).top`)], [pos, true])
    } else check(name + (split ? '：拆开后没有空行' : '：回车后空段看得见且只有一行'), rows.filter(row => row.blank).length, split ? 0 : 1)
    await typeIn('新')
    check(name, await text(), expected)
  }
  {
    const clickAt = async pos => {
      const point = await evaluate(`(() => {
        const rect = v.coordsAtPos(${pos}, 1)
        return { x: v.contentDOM.getBoundingClientRect().left + 2, y: (rect.top + rect.bottom) / 2 }
      })()`)
      for (const type of ['mousePressed', 'mouseReleased']) {
        await send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 })
      }
    }
    await reset('1. 测试\n2. \n\n8. 下一项')
    await clickAt(9)
    check('点击空列表项的序号一行可以放光标', await head(), 9)
    await key('Enter')
    check('空项回车退出后光标在可输入空段', await head(), 7)
    await key('ArrowUp')
    await key('ArrowDown')
    check('上下键能往返退出列表留下的空段', await head(), 7)
    await key('ArrowDown')
    await clickAt(7)
    check('从下一列表点击空段左缘回到空段', await head(), 7)
    await key('Enter')
    check('退出列表留下的空段按一次回车再新起一段', (await metrics()).filter(row => row.blank).length, 2)

    await reset('- 甲\n\n  续段\n\n  \n- 乙', 13)
    await key('ArrowUp')
    await key('ArrowDown')
    check('列表里新起的空续段可用方向键回到', await head(), 13)
    await key('ArrowDown')
    await clickAt(13)
    check('列表里带缩进的空续段左侧可点中', await head(), 13)
  }
  // 回车新起的空段按打字后的正文段来排：打字前后段距一样，不跳；退格撤掉空段回到原文，不把引用拆开。
  for (const [name, doc, caret] of [['正文', '甲\n\n乙', 1], ['引用', '> 甲\n>\n> 乙', 3], ['列表项续段', '- 丙\n\n  甲\n\n  乙', 8]]) {
    const space = rows => { const i = rows.findIndex(row => row.text.includes('甲')); return rows[i + 1].top - rows[i].bottom }
    await reset(doc, caret)
    await key('Enter')
    const before = space(await metrics())
    await typeIn('新')
    const after = space(await metrics())
    check(`${name}空段打字前后段距一致（${before.toFixed(1)} / ${after.toFixed(1)}px）`, Math.abs(before - after) < 1)
    await reset(doc, caret)
    await key('Enter')
    await key('Backspace')
    if (name === '列表项续段') {
      check('新项退格成为上一项的空续段', [await text(), await head()], ['- 丙\n\n  甲\n\n  \n\n  乙', 12])
      await key('Backspace')
    }
    check(`${name}退出空段回到原文`, await text(), doc)
    check(`${name}退出空段光标回到原处`, await evaluate('v.state.selection.main.head'), caret)
    await key('Backspace')
    check(`${name}回车后连按退格不拆开容器`, !/(^|\n)>>/.test(await text()) && (await text()).endsWith(doc.slice(caret)))
  }
  {
    await reset('> 甲\n>\n> 乙', 3)
    await key('Enter')
    await key('Enter')
    check('引用段尾连按两次回车从中间断开引用', await text(), '> 甲\n\n\n\n> 乙')
    await key('Backspace')
    check('断开后退格撤掉空段', await text(), '> 甲\n\n> 乙')
  }
  // 越过引用、列表里的分隔，光标落在被藏起来的标记后面；段首退格合并两段，不把字踢出引用。
  for (const [name, doc, caret, keyName, expected] of [
    ['引用里右键越过分隔', '> 甲\n>\n> 乙', 3, 'ArrowRight', '> 甲\n>\n> 新乙'],
    ['引用里下键越过分隔', '> 甲\n>\n> 乙', 3, 'ArrowDown', '> 甲\n>\n> 乙新'],
    ['列表项里右键越过分隔', '- 甲\n\n  乙', 3, 'ArrowRight', '- 甲\n\n  新乙'],
    ['引用里表格后右键越过分隔', '> | A |\n> | --- |\n> | x |\n>\n> 乙', 23, 'ArrowRight', '> | A |\n> | --- |\n> | x |\n>\n> 新乙'],
    ['引用里段首退格合并两段', '> 甲\n>\n> 乙', 8, 'Backspace', '> 甲新乙'],
  ]) {
    await reset(doc, caret)
    await key(keyName)
    await typeIn('新')
    check(name, await text(), expected)
  }
  await reset(spacingDoc)
  await evaluate("v.contentDOM.style.setProperty('--editor-font-size','24px')")
  await sleep(60)
  const large = await metrics(), largeIndex = large.findIndex(row => row.text === '三级')
  check('放大字号后标题间距跟随字号', Math.abs(large[largeIndex].top - large[largeIndex - 1].bottom - 30) < 1)
  await evaluate("v.contentDOM.style.removeProperty('--editor-font-size')")
  // 等待已有用户输入的自动保存落盘，再用外部修改驱动真实的文件监听。
  const savedText = await text()
  for (let i = 0; i < 100; i++) {
    if (readFileSync(fixture, 'utf8') === savedText && await evaluate("!document.querySelector('.tab-entry.active.dirty')")) break
    await sleep(100)
  }
  check('外部写入前自动保存已完成', readFileSync(fixture, 'utf8'), savedText)
  // 主进程保存后会重建 watcher，FSEvents 历史事件的抑制窗口为 300ms。
  await sleep(350)
  const externallyWritten = '外部第一段\n\n### 外部标题\n\n外部正文\n'
  writeFileSync(fixture, externallyWritten)
  for (let i = 0; i < 60 && await text() !== externallyWritten; i++) await sleep(100)
  check('外部文件更新刷新排版且保真', await text(), externallyWritten)
  check('外部更新后无额外空行', (await metrics()).filter(row => row.blank).length <= 1)

  // 远处的编辑不能让上方没变的列表行失去已量好的高度：列表圆点每次重建都被当成新部件时，
  // CodeMirror 会把这一行（连同并进来的空行和块间留白）改回估算高度，视口上方整体移位。
  {
    const filler = Array.from({ length: 300 }, (_, i) => `填充段落 ${i}，这里是一些文字。`).join('\n\n')
    const doc = '开头段落\n\n- 列表里的代码\n\n  ```text\n  x\n  ```\n\n> - 引用里的列表\n>\n>   第二段\n\n' + filler + '\n'
    await reset(doc)
    await sleep(300)
    const probe = `(() => { const at = n => v.lineBlockAt(v.state.doc.line(n).from).height; return [at(3), at(9)] })()`
    // 不滚动，圆点所在行一直在视口里：远处插一个字后仍应是同一个 DOM 节点。
    const bullet = await evaluate(`(window.__bullet = v.contentDOM.querySelector('.cm-md-li-bullet'), !!__bullet)`)
    await evaluate(`v.dispatch({ changes: { from: v.state.doc.length, insert: '尾' }, userEvent: 'input.type' }); void 0`)
    await sleep(300)
    check('远处编辑不重建列表圆点', bullet && await evaluate('__bullet.isConnected && v.contentDOM.querySelector(".cm-md-li-bullet") === __bullet'))
    const before = await evaluate(probe)
    await evaluate('v.scrollDOM.scrollTop = v.scrollDOM.scrollHeight; void 0')
    await sleep(300)
    await evaluate(`v.dispatch({ changes: { from: v.state.doc.length, insert: '尾' }, userEvent: 'input.type' }); void 0`)
    await sleep(300)
    check('远处编辑后上方列表行保留量好的高度', JSON.stringify(await evaluate(probe)), JSON.stringify(before))
  }
  const screenshotDir = process.argv[process.argv.indexOf('--screenshots') + 1]
  if (process.argv.includes('--screenshots') && screenshotDir) {
    mkdirSync(resolve(screenshotDir), { recursive: true })
    const sample = '# 标题与段落排版\n\n' + spacingDoc + '\n\n' + codeDoc + '\n\n- 第一项\n- 第二项\n'
    for (const theme of ['elegant', 'dark']) {
      await evaluate(`document.body.className='theme-${theme}'`)
      await reset(sample)
      const { data } = await send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(resolve(screenshotDir), theme + '-after.png'), Buffer.from(data, 'base64'))
    }
  }
  console.log(`段落排版验收通过：${count} 项。`)
} finally {
  socket?.close()
  stopVerifyApp(udd)
  app.kill()
}
