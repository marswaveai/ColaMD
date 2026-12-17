#!/usr/bin/env node
// 列表的输入手感验收：回车续行、行首退格、缩进、待办框、代码围栏、引用、有序号补位。
//
// 为什么单独一个脚本：列表手感是**手工拼起来的**行为（CodeMirror 6 只给纯文本，
// 续标记、行首退格这些得自己决定交给谁），它不在类型系统里，也不在任何一条渲染断言里。
// 2026-11-11 橘子报「换行，删行，多空格，少空格，各种乱跳，有时候还会多一行」，
// 逐条查下来是一串边界叠在一起。这个脚本把每一处钉住，防止下次动内核、动装饰层、
// 动语言包命令时又悄悄退化。
//
// 行中回车也续标记、行首退格先拆结构再粘行、待办框后面退格只拆框、
// 代码围栏里不接管、引用前缀不丢。
//
// 用法: npm run verify:list（先 npm run build）
// 键盘走 CDP 真键事件（合成的 KeyboardEvent CodeMirror 不认）；文档与光标从
// `.cm-content` 上挂的视图读（与 verify:features 的 typing 断言同一条路）。
import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { assertBuildFresh } from './build-freshness.mjs'
import { stopVerifyApp, verifyWorkdir, waitForDebugPort } from './verify-workdir.mjs'

assertBuildFresh()
const { dir: WORK, udd } = verifyWorkdir('list-input')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    let id = 0
    const pending = new Map()
    ws.addEventListener('open', () => resolve({
      send(method, params = {}) {
        return new Promise((res, rej) => {
          const msgId = ++id
          pending.set(msgId, { res, rej })
          ws.send(JSON.stringify({ id: msgId, method, params }))
        })
      },
      close: () => ws.close()
    }))
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data)
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id)
        pending.delete(msg.id)
        msg.error ? rej(new Error(JSON.stringify(msg.error))) : res(msg.result)
      }
    })
    ws.addEventListener('error', () => reject(new Error(`连接不上 ${url}`)))
    ws.addEventListener('close', () => {
      for (const [, p] of pending) p.rej(new Error('调试目标已关闭（窗口被杀了？）'))
      pending.clear()
    })
  })
}

async function waitTarget(port, predicate, ms = 30000) {
  const started = Date.now()
  while (Date.now() - started < ms) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
      const hit = list.find(predicate)
      if (hit) return hit
    } catch { /* 还没起来 */ }
    await sleep(250)
  }
  throw new Error('等不到调试目标')
}

function evaluate(client, expression) {
  return client.send('Runtime.evaluate', {
    expression, includeCommandLineAPI: false, returnByValue: true, awaitPromise: true
  }).then((result) => {
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails).slice(0, 500))
    return result.result?.value
  })
}

const KEYS = {
  Enter: { key: 'Enter', code: 'Enter', vkc: 13 },
  Backspace: { key: 'Backspace', code: 'Backspace', vkc: 8 },
  Delete: { key: 'Delete', code: 'Delete', vkc: 46 },
  Tab: { key: 'Tab', code: 'Tab', vkc: 9 },
  Escape: { key: 'Escape', code: 'Escape', vkc: 27 },
  Home: { key: 'Home', code: 'Home', vkc: 36 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vkc: 37 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vkc: 38 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vkc: 39 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vkc: 40 },
  KeyZ: { key: 'z', code: 'KeyZ', vkc: 90 },
  // ⇧⌘Z 要发大写 Z：小写会先命中撤销。
  ShiftKeyZ: { key: 'Z', code: 'KeyZ', vkc: 90 },
}

async function press(renderer, name, modifiers = 0) {
  const k = KEYS[name]
  for (const type of ['rawKeyDown', 'keyUp']) {
    await renderer.send('Input.dispatchKeyEvent', {
      type, key: k.key, code: k.code, windowsVirtualKeyCode: k.vkc, modifiers
    })
  }
  await sleep(120)
}

const checks = []
function check(name, ok, detail) {
  checks.push({ name, ok, detail })
}

function reportChecks() {
  const failed = checks.filter((c) => !c.ok)
  for (const c of checks) {
    console.log(`${c.ok ? '✓' : '✗'} ${c.name}${c.ok ? '' : `  ← ${c.detail}`}`)
  }
  console.log(failed.length
    ? `\n✗ ${failed.length}/${checks.length} 条没通过`
    : `\n✓ ${checks.length} 条全通过`)
  if (failed.length) process.exitCode = 1
}

/** 页面侧的视图：`.cm-content` 上挂着 CodeMirror 的 tile，顺着能拿到 EditorView。 */
const VIEW = `(() => {
  const content = document.querySelector('#editor .cm-content')
  const tile = content && (content.cmTile || content.cmView)
  return tile && tile.root && tile.root.view
})()`

// 场景：起手文档、光标位置（`[锚点, 头]`，头省略即空选区）、按键、期望的文档全文。
// 光标位置一律用「某个片段的下标」算出来，写死数字在中文文档里对不上。
const at = (doc, frag, offset = 0) => doc.indexOf(frag) + offset

// 竖线标记按键前后的光标。保留空项标记后的空格，段间空行不带缩进。
const listSplits = [
  ['无序列表续行 1111末尾 回车一次', '- 1111|\n  2222', '- 1111\n- |2222'],
  ['无序列表续行 1111末尾 回车两次', '- 1111|\n  2222', '- 1111\n- \n- |2222'],
  ['无序列表续行 1111末尾 回车后退格', '- 1111|\n  2222', '- 1111\n\n  |2222'],
  ['无序列表续行 1111中间 回车一次', '- 11|11\n  2222', '- 11\n- |11\n  2222'],
  ['无序列表续行 1111中间 回车两次', '- 11|11\n  2222', '- 11\n- \n- |11\n  2222'],
  ['无序列表续行 1111中间 回车后退格', '- 11|11\n  2222', '- 11\n\n  |11\n  2222'],
  ['无序列表续行 2222开头 回车一次', '- 1111\n  |2222', '- 1111\n- |2222'],
  ['无序列表续行 2222开头 回车两次', '- 1111\n  |2222', '- 1111\n- \n- |2222'],
  ['无序列表续行 2222开头 回车后退格', '- 1111\n  |2222', '- 1111\n\n  |2222'],
  ['无序列表续行 2222末尾 回车一次', '- 1111\n  2222|', '- 1111\n  2222\n- |'],
  ['无序列表续行 2222末尾 回车两次', '- 1111\n  2222|', '- 1111\n  2222\n\n|'],
  ['无序列表续行含下一项 1111末尾 回车一次', '- 1111|\n  2222\n- 3333', '- 1111\n- |2222\n- 3333'],
  ['无序列表续行含下一项 1111末尾 回车两次', '- 1111|\n  2222\n- 3333', '- 1111\n- \n- |2222\n- 3333'],
  ['无序列表续行含下一项 1111末尾 回车后退格', '- 1111|\n  2222\n- 3333', '- 1111\n\n  |2222\n\n- 3333'],
  ['无序列表续行含下一项 1111中间 回车一次', '- 11|11\n  2222\n- 3333', '- 11\n- |11\n  2222\n- 3333'],
  ['无序列表续行含下一项 1111中间 回车两次', '- 11|11\n  2222\n- 3333', '- 11\n- \n- |11\n  2222\n- 3333'],
  ['无序列表续行含下一项 1111中间 回车后退格', '- 11|11\n  2222\n- 3333', '- 11\n\n  |11\n  2222\n\n- 3333'],
  ['无序列表续行含下一项 2222开头 回车一次', '- 1111\n  |2222\n- 3333', '- 1111\n- |2222\n- 3333'],
  ['无序列表续行含下一项 2222开头 回车两次', '- 1111\n  |2222\n- 3333', '- 1111\n- \n- |2222\n- 3333'],
  ['无序列表续行含下一项 2222开头 回车后退格', '- 1111\n  |2222\n- 3333', '- 1111\n\n  |2222\n\n- 3333'],
  ['有序列表续行 1111末尾 回车一次', '1. 1111|\n   2222', '1. 1111\n2. |2222'],
  ['有序列表续行 1111末尾 回车两次', '1. 1111|\n   2222', '1. 1111\n2. \n3. |2222'],
  ['有序列表续行 1111末尾 回车后退格', '1. 1111|\n   2222', '1. 1111\n\n   |2222'],
  ['有序列表续行 1111中间 回车一次', '1. 11|11\n   2222', '1. 11\n2. |11\n   2222'],
  ['有序列表续行 1111中间 回车两次', '1. 11|11\n   2222', '1. 11\n2. \n3. |11\n   2222'],
  ['有序列表续行 1111中间 回车后退格', '1. 11|11\n   2222', '1. 11\n\n   |11\n   2222'],
  ['有序列表续行 2222开头 回车一次', '1. 1111\n   |2222', '1. 1111\n2. |2222'],
  ['有序列表续行 2222开头 回车两次', '1. 1111\n   |2222', '1. 1111\n2. \n3. |2222'],
  ['有序列表续行 2222开头 回车后退格', '1. 1111\n   |2222', '1. 1111\n\n   |2222'],
  ['引用里的列表 1111末尾 回车一次', '> - 1111|\n>   2222', '> - 1111\n> - |2222'],
  ['引用里的列表 1111末尾 回车两次', '> - 1111|\n>   2222', '> - 1111\n> - \n> - |2222'],
  ['引用里的列表 1111末尾 回车后退格', '> - 1111|\n>   2222', '> - 1111\n>\n>   |2222'],
  ['引用里的列表 1111中间 回车一次', '> - 11|11\n>   2222', '> - 11\n> - |11\n>   2222'],
  ['引用里的列表 1111中间 回车两次', '> - 11|11\n>   2222', '> - 11\n> - \n> - |11\n>   2222'],
  ['引用里的列表 1111中间 回车后退格', '> - 11|11\n>   2222', '> - 11\n>\n>   |11\n>   2222'],
  ['引用里的列表 2222开头 回车一次', '> - 1111\n>   |2222', '> - 1111\n> - |2222'],
  ['引用里的列表 2222开头 回车两次', '> - 1111\n>   |2222', '> - 1111\n> - \n> - |2222'],
  ['引用里的列表 2222开头 回车后退格', '> - 1111\n>   |2222', '> - 1111\n>\n>   |2222'],
  ['列表已分段 1111末尾 回车一次', '- 1111|\n\n  2222', '- 1111\n\n- |\n\n  2222'],
  ['列表已分段 1111末尾 回车两次', '- 1111|\n\n  2222', '- 1111\n\n- \n\n- |\n\n  2222'],
  ['列表已分段 1111末尾 回车后退格', '- 1111|\n\n  2222', '- 1111\n\n  |\n\n  2222'],
].map(([name, before, after]) => ({
  name, doc: before.replace('|', ''), cursor: () => [before.indexOf('|')],
  keys: name.endsWith('回车一次') ? ['Enter'] : ['Enter', name.endsWith('退格') ? 'Backspace' : 'Enter'],
  expect: after.replace('|', ''), expectHead: () => after.indexOf('|')
}))

const scenarios = [
  ...listSplits,
  { name: '有序项进位带走续行并补足缩进', doc: '9. 甲乙\n   丙\n10. 丁', cursor: d => [at(d, '乙')], keys: ['Enter'],
    expect: '9. 甲\n10. 乙\n    丙\n11. 丁', expectHead: d => at(d, '乙') },
  { name: '有序项带后段连续拆分保持续号', doc: '1. 甲\n\n   乙', cursor: d => [at(d, '甲') + 1], keys: ['Enter', 'Enter'],
    expect: '1. 甲\n\n2. \n\n3. \n\n   乙', expectHead: d => at(d, '3. ') + 3 },
  { name: '行尾回车续一条', doc: '- 甲\n- 乙', cursor: (d) => [d.indexOf('\n')], keys: ['Enter'], expect: '- 甲\n- \n- 乙', expectHead: (d) => at(d, '- \n- 乙') + 2 },
  { name: '空条目回车退出列表', doc: '- 甲\n- ', cursor: (d) => [d.length], keys: ['Enter'], expect: '- 甲\n\n' },
  // 光标在行中按回车是断句，断出来的仍然是两条列表项
  { name: '行中回车续标记', doc: '- 甲乙', cursor: (d) => [at(d, '乙')], keys: ['Enter'], expect: '- 甲\n- 乙', expectHead: (d) => at(d, '乙') },
  { name: '待办行尾回车续待办', doc: '- [ ] 甲', cursor: (d) => [d.length], keys: ['Enter'], expect: '- [ ] 甲\n- [ ] ' },
  { name: '有序行尾回车续下号', doc: '1. 甲', cursor: (d) => [d.length], keys: ['Enter'], expect: '1. 甲\n2. ', expectHead: (d) => d.length },
  // 行首退格先拆这一行的结构，最后才轮到粘行；不能落成 `- 甲- 乙`
  { name: '非首项行首退格拆标记成上一项续段而不是粘行', doc: '- 甲\n- 乙', cursor: (d) => [d.indexOf('\n') + 1], keys: ['Backspace'], expect: '- 甲\n\n  乙', expectHead: (d) => d.indexOf('乙') },
  { name: '普通段落前的列表行首退格拆标记', doc: '上文\n- 甲', cursor: (d) => [d.indexOf('\n') + 1], keys: ['Backspace'], expect: '上文\n甲' },
  { name: '缩进项行首退格先退一级', doc: '- 甲\n  - 乙', cursor: (d) => [at(d, '乙') - 2], keys: ['Backspace'], expect: '- 甲\n- 乙' },
  // 围栏里的 `- ` 是代码，不是列表
  { name: '代码围栏里回车不续列表', doc: '```\n- 甲\n```', cursor: (d) => [at(d, '甲') + 1], keys: ['Enter'], expect: '```\n- 甲\n\n```' },
  { name: '引用里的列表续行带 >', doc: '> - 甲', cursor: (d) => [d.length], keys: ['Enter'], expect: '> - 甲\n> - ' },
  { name: 'Tab 整行缩进', doc: '- 甲\n- 乙', cursor: (d) => [at(d, '乙') - 2], keys: ['Tab'], expect: '- 甲\n  - 乙', expectHead: (d) => at(d, '乙') - 2 },
  { name: 'Shift+Tab 整行退一级', doc: '- 甲\n  - 乙', cursor: (d) => [at(d, '乙') - 2], keys: [['Tab', 8]], expect: '- 甲\n- 乙' },
  // 方框是原子区间：光标贴着它退格，不该把 `- ` 一起吞掉
  { name: '待办方框后退格只拆框', doc: '- [ ] 甲', cursor: (d) => [at(d, '甲')], keys: ['Backspace'], expect: '- 甲', expectHead: (d) => 2 },
  { name: '删中间一条有序项补号', doc: '1. 甲\n2. 乙\n3. 丙', cursor: (d) => [at(d, '乙') - 3, at(d, '丙') - 3], keys: ['Backspace'], expect: '1. 甲\n2. 丙' },
  { name: '嵌套行尾回车保留缩进', doc: '  - 甲', cursor: (d) => [d.length], keys: ['Enter'], expect: '  - 甲\n  - ' },
  { name: '方框后打字不破坏语法', doc: '- [ ] 甲', cursor: (d) => [at(d, '甲')], type: 'X', expect: '- [ ] X甲' },
  { name: '连按两次回车退出到空行', doc: '- 甲', cursor: (d) => [d.length], keys: ['Enter', 'Enter'], expect: '- 甲\n\n' },
  { name: '首行行首退格不删内容', doc: '- 甲', cursor: () => [0], keys: ['Backspace'], observe: '- 甲' },
  { name: '空待办回车退出列表', doc: '- [ ] ', cursor: (d) => [d.length], keys: ['Enter'], expect: '' },
  // 两行列表中间插一条，下一条的序号跟着走
  { name: '行中回车后序号顺延', doc: '1. 甲\n2. 乙', cursor: (d) => [d.length], keys: ['Enter'], expect: '1. 甲\n2. 乙\n3. ', expectHead: (d) => d.length },
  { name: '多位序号接着数', doc: '9. 甲', cursor: (d) => [d.length], keys: ['Enter'], expect: '9. 甲\n10. ' },
  { name: '已勾选的任务续成未勾选', doc: '- [x] 甲', cursor: (d) => [d.length], keys: ['Enter'], expect: '- [x] 甲\n- [ ] ', expectHead: (d) => d.length },
  { name: '深层嵌套回车保留层级', doc: '- 甲\n    - 乙', cursor: (d) => [d.length], keys: ['Enter'], expect: '- 甲\n    - 乙\n    - ', expectHead: (d) => d.length },
  { name: '引用里多行列表中间插一条', doc: '> - 甲\n> - 乙', cursor: (d) => [at(d, '甲') + 1], keys: ['Enter'], expect: '> - 甲\n> - \n> - 乙' },
  { name: '松散列表回车不凭空多插空行', doc: '1. 甲\n\n2. 乙', cursor: (d) => [d.length], keys: ['Enter'], expect: '1. 甲\n\n2. 乙\n3. ', expectHead: (d) => d.length },
  { name: '文档末尾隔一行回车', doc: '- 甲\n\n', cursor: (d) => [at(d, '甲') + 1], keys: ['Enter'], expect: '- 甲\n- \n\n' },
  // 「多空格」的嫌疑：标记后本来就多打了空格的项
  { name: '标记后多空格续行不多留空格', doc: '-   甲', cursor: (d) => [d.length], keys: ['Enter'], observe: '' },
  // 渲染模式下标记隐藏，正文首字前退格必须干净拆标记或退缩进，绝不留下 2/4 个空格（2026-11-11）
  { name: '标记后按退格干净拆标记不留空格', doc: '- 甲', cursor: (d) => [at(d, '甲')], keys: ['Backspace'], expect: '甲', expectHead: () => 0 },
  { name: '二级列表首字前退格退成一级不留四空格', doc: '- 甲\n  - 乙', cursor: (d) => [at(d, '乙')], keys: ['Backspace'], expect: '- 甲\n- 乙', expectHead: (d) => at(d, '乙') },
  { name: '三级列表首字前退格退成二级', doc: '- 甲\n  - 乙\n    - 丙', cursor: (d) => [at(d, '丙')], keys: ['Backspace'], expect: '- 甲\n  - 乙\n  - 丙', expectHead: (d) => at(d, '丙') },
  // 有序列表退格契约（2026-11-20 橘子拍板）：
  // 第一项首字前退格 -> 第一行取消列表格式，下方立刻变成 1. / 2. 且格式不丢；
  // 非首项首字前退格 -> 有正文时保留为续段，空项去掉标记后留在原行。
  { name: '有序列表首项退格取消第一行格式且下方归 1.', doc: '1. 测试\n2. 测试\n3. ', cursor: (d) => [at(d, '测试')], keys: ['Backspace'], expect: '测试\n1. 测试\n2. ', expectHead: () => 0 },
  { name: '普通段落下方删掉整行 1. 下方立刻归 1.', doc: '测试\n1. 第一条\n2. 测试\n3. ', cursor: (d) => [at(d, '1. 第一条'), at(d, '2. 测试')], keys: ['Backspace'], expect: '测试\n1. 测试\n2. ' },
  { name: '有序列表非首项首字前退格成上一项续段，后面的项续号', doc: '1. 甲\n2. 乙\n3. 丙', cursor: (d) => [at(d, '乙')], keys: ['Backspace'], expect: '1. 甲\n\n   乙\n\n2. 丙', expectHead: (d) => at(d, '乙') },
  { name: '两位序号非首项退格对齐上一项正文', doc: '9. 甲\n10. 乙', cursor: (d) => [at(d, '乙')], keys: ['Backspace'], expect: '9. 甲\n\n   乙', expectHead: (d) => at(d, '乙') },
  { name: '有序列表末尾空项退格后原地变成上一项的续段', doc: '1. 测试\n2. ', cursor: (d) => [d.length], keys: ['Backspace'], expect: '1. 测试\n\n   ', expectHead: (d) => d.length },
  { name: '无序列表末尾空项退格后原地变成上一项的续段', doc: '- 甲\n- ', cursor: (d) => [d.length], keys: ['Backspace'], expect: '- 甲\n\n  ', expectHead: (d) => d.length },
  { name: '两层引用中的空列表项退格保留引用和当前续段', doc: '> > 1. 甲\n> > 2. ', cursor: (d) => [d.length], keys: ['Backspace'], expect: '> > 1. 甲\n> >\n> >    ', expectHead: (d) => d.length },
  { name: '空项留下的行再退格才合并上一行', doc: '1. 测试\n2. ', cursor: (d) => [d.length], keys: ['Backspace', 'Backspace'], expect: '1. 测试', expectHead: (d) => d.length },
  { name: '退出空项后撤销恢复标记和光标', doc: '1. 测试\n2. ', cursor: (d) => [d.length], keys: ['Backspace', ['KeyZ', process.platform === 'darwin' ? 4 : 2]], expect: '1. 测试\n2. ', expectHead: (d) => d.length },
  { name: '重做退出空项恢复可输入落点并保留两条内层引用', doc: '> - 甲\n> - \n> >\n> >\n> 乙',
    cursor: (d) => [d.indexOf('\n', d.indexOf('\n') + 1)],
    keys: ['Enter', ['KeyZ', process.platform === 'darwin' ? 4 : 2], ['KeyZ', process.platform === 'darwin' ? 12 : 10]],
    expect: '> - 甲\n>\n> \n>\n> >\n> >\n> 乙', expectHead: () => 10 },
  { name: '段中回车拆项后退格成续段、再退格回顶格、Tab 回到正文下', doc: '1. 甲乙\n2. 丙', cursor: (d) => [at(d, '乙')], keys: ['Enter', 'Backspace', 'Backspace', 'Tab'], expect: '1. 甲\n   乙\n2. 丙', expectHead: (d) => at(d, '乙') },
  { name: '列表下隔空行的段落 Tab 对齐外层正文', doc: '1. 甲\n   - 乙\n\n丙', cursor: (d) => [at(d, '丙')], keys: ['Tab'], expect: '1. 甲\n   - 乙\n\n   丙', expectHead: (d) => at(d, '丙') },
  { name: '列表下隔空行的段落再按 Tab 对齐里层正文、不插制表符', doc: '1. 甲\n   - 乙\n\n丙', cursor: (d) => [at(d, '丙')], keys: ['Tab', 'Tab', 'Tab'], expect: '1. 甲\n   - 乙\n\n     丙', expectHead: (d) => at(d, '丙') },
  { name: '列表下隔空行的段落 Shift+Tab 逐级退回', doc: '1. 甲\n   - 乙\n\n     丙', cursor: (d) => [at(d, '丙')], keys: [['Tab', 8]], expect: '1. 甲\n   - 乙\n\n   丙', expectHead: (d) => at(d, '丙') },
  { name: '列表中间的空项退格后保留可输入续段', doc: '1. 甲\n2. \n3. 丙', cursor: (d) => [at(d, '2. ') + 3], keys: ['Backspace'], expect: '1. 甲\n\n   \n1. 丙', expectHead: () => 9 },
  { name: '行尾向前删除只并下一项的正文并补号', doc: '1. 甲\n2. 乙\n3. 丙', cursor: (d) => [at(d, '\n')], keys: ['Delete'], expect: '1. 甲乙\n2. 丙', expectHead: (d) => at(d, '乙') },
  { name: '行尾向前删除跨已隐藏的空行，只并下一项正文', doc: '1. 甲\n\n2. 乙', cursor: (d) => [at(d, '\n')], keys: ['Delete'], expect: '1. 甲乙', expectHead: (d) => at(d, '乙') },
  { name: '行尾向前删除经过分隔时保留代码块', doc: '甲\n\n    > 乙', cursor: (d) => [at(d, '\n')], keys: ['Delete'], expect: '甲\n\n    > 乙', expectHead: (d) => at(d, '>') },
  { name: '行尾向前删除保留列表起始的围栏代码', doc: '甲\n\n- ```\n  乙\n  ```', cursor: (d) => [at(d, '\n')], keys: ['Delete'],
    expect: '甲\n\n- ```\n  乙\n  ```', expectHead: (d) => at(d, '```') },
  { name: '行尾向前删除保留下方子列表', doc: '1. 甲\n    1. 乙\n        1. 丙\n2. 丁', cursor: (d) => [at(d, '\n')], keys: ['Delete'], expect: '1. 甲乙\n    1. 丙\n2. 丁', expectHead: (d) => at(d, '乙') },
  { name: '行尾向前删除只并下一引用行的正文', doc: '> 甲\n> 乙', cursor: (d) => [at(d, '\n')], keys: ['Delete'], expect: '> 甲乙', expectHead: (d) => at(d, '乙') },
  { name: '缩进代码的序号后退格只删一个空格', doc: '    1. 示例', cursor: (d) => [at(d, '示例')], keys: ['Backspace'], expect: '    1.示例' },
  { name: '引用内缩进代码行尾退格保留字面大于号', doc: '>     > ', cursor: (d) => [d.length], keys: ['Backspace'],
    expect: '>     >', expectHead: (d) => d.length },
  { name: '缩进代码行尾回车沿用代码缩进，不续编号', doc: '    7. 示例', cursor: (d) => [d.length], keys: ['Enter'], expect: '    7. 示例\n    ' },
  { name: '引用内缩进代码回车保留引用和代码缩进', doc: '>     甲乙', cursor: (d) => [at(d, '乙')], keys: ['Enter'],
    expect: '>     甲\n>     乙', expectHead: (d) => at(d, '乙') },
  { name: '引用内缩进代码把大于号保留为代码正文', doc: '>     甲\n>     > 乙', cursor: (d) => [at(d, '乙')], keys: ['Enter'],
    expect: '>     甲\n>     > \n>     乙', expectHead: (d) => at(d, '乙') },
  { name: '单层引用首字前连续 Tab 保留引用正文',
    doc: '> 引用', cursor: (d) => [at(d, '引用')], keys: ['Tab', 'Tab', 'Tab'],
    expect: '> \u200b\t\t\t引用', expectHead: (d) => at(d, '引用') },
  { name: '双层引用首字前连续 Tab 只插入一个前导保护字符',
    doc: '> > 引用', cursor: (d) => [at(d, '引用')], keys: ['Tab', 'Tab', 'Tab'],
    expect: '> > \u200b\t\t\t引用', expectHead: (d) => at(d, '引用') },
  { name: '引用内反向选区 Tab 在原位置替换选中文字',
    doc: '> 甲乙丙', cursor: (d) => [at(d, '丙'), at(d, '乙')], keys: ['Tab'],
    expect: '> 甲\t丙', expectHead: (d) => at(d, '丙') },
  { name: '引用首字前退格同时移除最后一个 Tab 和前导保护字符',
    doc: '> 引用', cursor: (d) => [at(d, '引用')], keys: ['Tab', 'Tab', 'Backspace', 'Backspace'],
    expect: '> 引用', expectHead: (d) => at(d, '引用') },
  // 保护字符只跟着前导 Tab 存在：Tab 被任何方式删掉，保护字符同一笔删掉；还剩前导 Tab，保护字符留着。
  { name: '段首 Tab 后左移、向前删除，不留保护字符',
    doc: '测试正文。', cursor: () => [0], keys: ['Tab', 'ArrowLeft', 'Delete'],
    expect: '测试正文。', expectHead: () => 0 },
  { name: '段首 Tab 后 Shift+← 选中再退格，不留保护字符',
    doc: '测试正文。', cursor: () => [0], keys: ['Tab', ['ArrowLeft', 8], 'Backspace'],
    expect: '测试正文。', expectHead: () => 0 },
  { name: '段首两个 Tab 左移、向前删除一个，保留保护字符',
    doc: '测试正文。', cursor: () => [0], keys: ['Tab', 'Tab', 'ArrowLeft', 'Delete'],
    expect: '​\t测试正文。', expectHead: () => 2 },
  { name: '段首两个 Tab 都选中再退格，不留保护字符',
    doc: '测试正文。', cursor: () => [0], keys: ['Tab', 'Tab', ['ArrowLeft', 8], ['ArrowLeft', 8], 'Backspace'],
    expect: '测试正文。', expectHead: () => 0 },
  { name: '段首向前删除连同第一个 Tab 一起删掉',
    doc: '甲\n\n​\t测试正文。', cursor: (d) => [at(d, '​')], keys: ['Delete'],
    expect: '甲\n\n测试正文。', expectHead: (d) => at(d, '测') },
  { name: '段首有两个 Tab 时向前删除只删一个，正文不变成代码',
    doc: '甲\n\n​\t\t测试正文。', cursor: (d) => [at(d, '​')], keys: ['Delete'],
    expect: '甲\n\n​\t测试正文。', expectHead: (d) => at(d, '​') },
  { name: '段首两个 Tab 之后退格删一个，保留保护字符',
    doc: '​\t\t测试正文。', cursor: (d) => [at(d, '测')], keys: ['Backspace'],
    expect: '​\t测试正文。', expectHead: (d) => at(d, '测') },
  { name: '光标不停在保护字符和 Tab 之间',
    doc: '​\t测试正文。', cursor: (d) => [at(d, '测')], keys: ['ArrowLeft'],
    expect: '​\t测试正文。', expectHead: () => 0 },
  { name: '选中段首 Tab 后打字替换，不留保护字符',
    doc: '​\t测试正文。', cursor: (d) => [at(d, '测'), at(d, '\t')], type: '甲',
    expect: '甲测试正文。', expectHead: (d) => at(d, '测') },
  { name: '引用首字前 Tab 后左移、向前删除，不留保护字符',
    doc: '> 引用', cursor: (d) => [at(d, '引用')], keys: ['Tab', 'ArrowLeft', 'Delete'],
    expect: '> 引用', expectHead: (d) => at(d, '引用') },
  { name: '列表首字前 Tab 后左移、向前删除，不留保护字符',
    doc: '- 甲', cursor: (d) => [at(d, '甲')], keys: ['Tab', 'ArrowLeft', 'Delete'],
    expect: '- 甲', expectHead: (d) => at(d, '甲') },
  { name: '在段首 Tab 前打字，Tab 不再是前导，不留保护字符',
    doc: '​\t测试正文。', cursor: () => [0], type: '甲',
    expect: '甲\t测试正文。', expectHead: () => 1 },
  { name: '引用里 Tab 前退格去掉引用，正文仍是段落不变代码',
    doc: '> ​\t引用', cursor: (d) => [at(d, '\t')], keys: ['Backspace'],
    expect: '​\t引用', expectHead: () => 0 },
  { name: '删掉段首 Tab 不动其他位置的零宽字符',
    doc: '甲​乙\n\n测试', cursor: (d) => [at(d, '测')], keys: ['Tab', 'ArrowLeft', 'Delete'],
    expect: '甲​乙\n\n测试', expectHead: (d) => at(d, '测') },
  { name: '行中零宽字符后的 Tab 退格只删 Tab',
    doc: '甲​\t乙', cursor: (d) => [at(d, '乙')], keys: ['Backspace'],
    expect: '甲​乙', expectHead: (d) => at(d, '乙') },
  { name: '顶层围栏代码 Tab 插在光标处',
    doc: '```md\n甲乙\n```', cursor: (d) => [at(d, '乙')], keys: ['Tab'],
    expect: '```md\n甲\t乙\n```', expectHead: (d) => at(d, '乙') },
  { name: '顶层围栏代码行尾 Tab 只在行尾写制表符，不整行缩进',
    doc: '```md\n甲乙\n  丙\n```', cursor: (d) => [at(d, '乙') + 1], keys: ['Tab'],
    expect: '```md\n甲乙\t\n  丙\n```', expectHead: (d) => at(d, '乙') + 2 },
  { name: '列表内围栏代码行尾 Tab 只在行尾写制表符',
    doc: '- 项目\n\n  ```md\n  第一行\n    第二行\n  ```', cursor: (d) => [at(d, '第一行') + 3], keys: ['Tab'],
    expect: '- 项目\n\n  ```md\n  第一行\t\n    第二行\n  ```', expectHead: (d) => at(d, '第一行') + 4 },
  { name: '引用内围栏代码 Tab 插在光标处',
    doc: '> ```md\n> 甲乙\n> ```', cursor: (d) => [at(d, '乙')], keys: ['Tab'],
    expect: '> ```md\n> 甲\t乙\n> ```', expectHead: (d) => at(d, '乙') },
  { name: '引用内缩进代码 Tab 保留引用与缩进代码前缀',
    doc: '>     甲乙', cursor: (d) => [at(d, '乙')], keys: ['Tab', 'Tab'],
    expect: '>     甲\t\t乙', expectHead: (d) => at(d, '乙') },
  { name: '引用内缩进代码 Shift+Tab 只移除额外的代码缩进',
    doc: '>     甲\n>       乙', cursor: (d) => [d.length], keys: [['Tab', 8], ['Tab', 8]],
    expect: '>     甲\n>     乙', expectHead: (d) => d.length },
  { name: '列表内围栏代码 Shift+Tab 不删维持列表归属的空格',
    doc: '- 项目\n\n  ```md\n  甲\n    乙\n  ```', cursor: (d) => [at(d, '乙') + 1], keys: [['Tab', 8], ['Tab', 8]],
    expect: '- 项目\n\n  ```md\n  甲\n  乙\n  ```', expectHead: (d) => at(d, '乙') + 1 },
  { name: '列表内围栏空代码行 Tab 补齐容器前缀后写制表符',
    doc: '- 项目\n\n  ```md\n\n  ```', cursor: (d) => [at(d, 'md\n') + 3], keys: ['Tab'],
    expect: '- 项目\n\n  ```md\n  \t\n  ```', expectHead: (d) => at(d, '\t') + 1 },
  { name: '多选引用代码 Tab 只缩进代码内容并保留反向选区',
    doc: '> ```md\n> 甲\n> 乙\n> ```', cursor: (d) => [at(d, '乙') + 1, at(d, '甲')], keys: ['Tab'],
    expect: '> ```md\n>   甲\n>   乙\n> ```', expectHead: (d) => at(d, '甲'), expectAnchor: (d) => at(d, '乙') + 1 },
  { name: '围栏标记行按 Tab 不改变结构',
    doc: '> ```md\n> 甲\n> ```', cursor: (d) => [d.length], keys: ['Tab', ['Tab', 8]],
    expect: '> ```md\n> 甲\n> ```', expectHead: (d) => d.length },
  { name: '代码退缩进不让字面的反引号提前结束围栏',
    doc: '> ```md\n>     ```\n> 甲\n> ```', cursor: (d) => [at(d, '\n> 甲')], keys: [['Tab', 8]],
    expect: '> ```md\n>     ```\n> 甲\n> ```', expectHead: (d) => at(d, '\n> 甲') },
  { name: '引用列表围栏回车保留容器与当前代码行缩进', doc: '> - ```\n>     甲乙\n>   ```',
    cursor: (d) => [at(d, '乙')], keys: ['Enter'], expect: '> - ```\n>     甲\n>     乙\n>   ```', expectHead: (d) => at(d, '乙') },
  { name: '列表围栏首行回车沿用列表缩进', doc: '- ```\n  甲\n  ```', cursor: (d) => [at(d, '\n')], keys: ['Enter'],
    expect: '- ```\n  \n  甲\n  ```', expectHead: (d) => d.indexOf('\n', d.indexOf('\n') + 1) },
  { name: '正文中未成列表的数字在回车时仍是正文', doc: '前文\n2026. 敬请期待', cursor: (d) => [d.length], keys: ['Enter'], expect: '前文\n2026. 敬请期待\n\n' },
  { name: '缩进代码中的大于号保持原样', doc: '    > 代码', cursor: (d) => [at(d, '代码')], keys: ['Backspace'], expect: '    >代码' },
  // 孤立空首项 `1. ` 按回车保留 1. 并续 2.；再按回车删除 2. 保留 1.（2026-11-20 橘子拍板）
  { name: '敲完 1. 空格直接回车保留 1. 并出 2.', doc: '1. ', cursor: (d) => [d.length], keys: ['Enter'], expect: '1. \n2. ', expectHead: (d) => d.length },
  { name: '普通文字下方敲 1. 空格直接回车保留 1. 并出 2.', doc: '测试\n1. ', cursor: (d) => [d.length], keys: ['Enter'], expect: '测试\n1. \n2. ', expectHead: (d) => d.length },
  { name: '1. 回车出 2. 后第二次回车删除 2. 保留 1.', doc: '1. ', cursor: (d) => [d.length], keys: ['Enter', 'Enter'], expect: '1. \n\n', expectHead: (d) => d.length },
  { name: '有内容项后连按两次回车退出列表', doc: '1. 甲', cursor: (d) => [d.length], keys: ['Enter', 'Enter'], expect: '1. 甲\n\n', expectHead: (d) => d.length },
  // 隔着空行彼此独立，都从 1. 起算（2026-11-20 橘子拍板）
  { name: '隔着空行敲 1. 空格保持 1. 不跨空行联动', doc: '1. 甲\n2. 乙\n\n1.', cursor: (d) => [d.length], type: ' ', expect: '1. 甲\n2. 乙\n\n1. ', expectHead: (d) => d.length },
  // 两项之间只隔一行空行会被段落排版收成分隔，退出时补成三行、光标在中间那行（看得见的空段）。
  { name: '中间空项回车退出形成空段后下方归 1.', doc: '1. 甲\n2. \n3. 丙', cursor: (d) => [at(d, '2. ') + 3], keys: ['Enter'], expect: '1. 甲\n\n\n\n1. 丙', expectHead: () => 6 },
  { name: '紧贴上一项敲 1. 空格顺延成下一号', doc: '1. 甲\n1.', cursor: (d) => [d.length], type: ' ', expect: '1. 甲\n2. ', expectHead: (d) => d.length },
  // 有序列表高级结构：进位护缩进、带子列表行尾回车、子树联动、首项正文 Tab、多行选区 Tab、软换行
  { name: '9. 涨成 10. 时旧 3 空格子项自动补缩进不脱钩', doc: '8. 甲\n9. 乙\n   1. 子', cursor: (d) => [at(d, '甲') + 1], keys: ['Enter'], expect: '8. 甲\n9. \n10. 乙\n    1. 子' },
  { name: '带子列表的父项行尾回车插入为第一条子项', doc: '1. 甲\n    1. 子1\n2. 乙', cursor: (d) => [at(d, '甲') + 1], keys: ['Enter'], expect: '1. 甲\n    1. \n    2. 子1\n2. 乙', expectHead: (d) => at(d, '    1. ') + 7 },
  { name: '有序项正文首字前回车在上方插空项原项顺延', doc: '1. 甲\n2. 乙', cursor: (d) => [at(d, '甲')], keys: ['Enter'], expect: '1. \n2. 甲\n3. 乙', expectHead: (d) => at(d, '甲') },
  // 无序项同理；上方新项必须保留标记后的空格，否则 `-` 不再算列表
  { name: '无序项正文首字前回车在上方插空项', doc: '正文\n\n- 甲\n- 乙', cursor: (d) => [at(d, '甲')], keys: ['Enter'], expect: '正文\n\n- \n- 甲\n- 乙', expectHead: (d) => at(d, '甲') },
  { name: '引用里无序项首字前回车保留 > 与空格', doc: '> - 甲', cursor: (d) => [at(d, '甲')], keys: ['Enter'], expect: '> - \n> - 甲', expectHead: (d) => at(d, '甲') },
  { name: '嵌套无序项首字前回车保留缩进', doc: '- 甲\n  * 乙', cursor: (d) => [at(d, '乙')], keys: ['Enter'], expect: '- 甲\n  * \n  * 乙', expectHead: (d) => at(d, '乙') },
  { name: '待办首字前回车在上方插未勾选空项', doc: '- [x] 甲', cursor: (d) => [at(d, '甲')], keys: ['Enter'], expect: '- [ ] \n- [x] 甲', expectHead: (d) => at(d, '甲') },
  { name: '子列表首项 Shift+Tab 退级后留下的子项归 1.', doc: '1. 甲\n    1. 乙\n    2. 丙', cursor: (d) => [at(d, '乙')], keys: [['Tab', 8]], expect: '1. 甲\n2. 乙\n    1. 丙', expectHead: (d) => at(d, '乙') },
  { name: '嵌套空子项回车先退一级成上层同级项', doc: '1. 甲\n    1. 乙\n    2. ', cursor: (d) => [d.length], keys: ['Enter'], expect: '1. 甲\n    1. 乙\n2. ', expectHead: (d) => d.length },
  { name: '带子列表父项 Tab 缩进时整棵子树联动', doc: '1. 甲\n2. 乙\n    1. 子1', cursor: (d) => [at(d, '乙')], keys: ['Tab'], expect: '1. 甲\n    1. 乙\n        1. 子1', expectHead: (d) => at(d, '乙') },
  { name: '带子列表父项 Shift+Tab 退级时整棵子树联动', doc: '1. 甲\n    1. 乙\n        1. 子1', cursor: (d) => [at(d, '乙')], keys: [['Tab', 8]], expect: '1. 甲\n2. 乙\n    1. 子1', expectHead: (d) => at(d, '乙') },
  { name: '有序列表第一项行尾 Tab 写入正文并保留下方编号',
    doc: '1. 甲\n2. 乙', cursor: (d) => [at(d, '甲') + 1], keys: ['Tab'], expect: '1. 甲\t\n2. 乙', expectHead: (d) => at(d, '\t') + 1 },
  { name: '有序列表第一项正文中间 Tab 插在光标处',
    doc: '1. 甲乙\n2. 丙', cursor: (d) => [at(d, '乙')], keys: ['Tab'], expect: '1. 甲\t乙\n2. 丙', expectHead: (d) => at(d, '乙') },
  { name: '首个子项首字前连续 Tab 写入制表符且不把正文变成代码块',
    doc: '- 父项\n\n  - 子项\n    > 引用', cursor: (d) => [at(d, '子项')], keys: ['Tab', 'Tab', 'Tab'],
    expect: '- 父项\n\n  - \u200b\t\t\t子项\n    > 引用', expectHead: (d) => at(d, '子项') },
  { name: '有序首项首字前 Tab 后退格恢复原文',
    doc: '1. 甲\n2. 乙', cursor: (d) => [at(d, '甲')], keys: ['Tab', 'Backspace'],
    expect: '1. 甲\n2. 乙', expectHead: (d) => at(d, '甲') },
  { name: '正文行首连续 Tab 写入制表符且仍是正文',
    doc: '甲\n\n正文内容', cursor: (d) => [at(d, '正文')], keys: ['Tab', 'Tab'],
    expect: '甲\n\n\u200b\t\t正文内容', expectHead: (d) => at(d, '正文') },
  { name: '正文行首 Tab 后连按退格恢复原文',
    doc: '正文内容', cursor: (d) => [0], keys: ['Tab', 'Tab', 'Backspace', 'Backspace'],
    expect: '正文内容', expectHead: () => 0 },
  { name: '任务项首字前 Tab 写入保护字符，仍是任务项',
    doc: '- [ ] 甲', cursor: (d) => [at(d, '甲')], keys: ['Tab'],
    expect: '- [ ] \u200b\t甲', expectHead: (d) => at(d, '甲') },
  { name: '正文中间 Tab 只写制表符',
    doc: '甲乙', cursor: (d) => [at(d, '乙')], keys: ['Tab'],
    expect: '甲\t乙', expectHead: (d) => at(d, '乙') },
  { name: '正文行尾 Tab 只写制表符',
    doc: '甲乙', cursor: (d) => [d.length], keys: ['Tab'],
    expect: '甲乙\t', expectHead: (d) => d.length },
  { name: '段落第二行行首 Tab 写入保护字符，仍是同一段',
    doc: '甲\n乙', cursor: (d) => [at(d, '乙')], keys: ['Tab'],
    expect: '甲\n\u200b\t乙', expectHead: (d) => at(d, '乙') },
  // 标记后多打的空格是正文里的字：光标能停进去，退格、向前删除一次只删一个。
  { name: '有序项首字前多打空格，退格一次删一个',
    doc: '1. 甲', cursor: (d) => [at(d, '甲')], type: '   ', keys: ['Backspace'],
    expect: '1.   甲', expectHead: (d) => at(d, '甲') },
  { name: '有序项多打的空格退完后再退格才取消列表',
    doc: '1. 甲', cursor: (d) => [at(d, '甲')], type: '  ', keys: ['Backspace', 'Backspace', 'Backspace'],
    expect: '甲', expectHead: () => 0 },
  { name: '有序项多打空格后左移再向前删除，只删一个空格',
    doc: '1. 甲', cursor: (d) => [at(d, '甲')], type: '  ', keys: ['ArrowLeft', 'ArrowLeft', 'Delete'],
    expect: '1.  甲', expectHead: () => 3 },
  { name: '两位序号首字前多打空格，退格一次删一个',
    doc: '10. 甲', cursor: (d) => [at(d, '甲')], type: '   ', keys: ['Backspace'],
    expect: '10.   甲', expectHead: (d) => at(d, '甲') },
  { name: '无序项首字前多打空格，退格一次删一个',
    doc: '- 甲', cursor: (d) => [at(d, '甲')], type: '   ', keys: ['Backspace'],
    expect: '-   甲', expectHead: (d) => at(d, '甲') },
  { name: '嵌套项首字前多打空格，退格一次删一个、不退级',
    doc: '1. 父\n   1. 甲', cursor: (d) => [at(d, '甲')], type: '  ', keys: ['Backspace'],
    expect: '1. 父\n   1.  甲', expectHead: (d) => at(d, '甲') },
  { name: '任务项首字前多打空格，退格一次删一个、保留任务框',
    doc: '- [ ] 甲', cursor: (d) => [at(d, '甲')], type: '  ', keys: ['Backspace'],
    expect: '- [ ]  甲', expectHead: (d) => at(d, '甲') },
  { name: '引用首字前多打空格，退格一次删一个',
    doc: '> 甲', cursor: (d) => [at(d, '甲')], type: '   ', keys: ['Backspace'],
    expect: '>   甲', expectHead: (d) => at(d, '甲') },
  { name: '引用里多打成缩进代码的空格，退格也只删一个',
    doc: '> 甲', cursor: (d) => [at(d, '甲')], type: '     ', keys: ['Backspace'],
    expect: '>     甲', expectHead: (d) => at(d, '甲') },
  { name: '引用里的列表多打空格后左移再向前删除，只删一个空格',
    doc: '> 1. 甲', cursor: (d) => [at(d, '甲')], type: '  ', keys: ['ArrowLeft', 'ArrowLeft', 'Delete'],
    expect: '> 1.  甲', expectHead: () => 5 },
  { name: '正文段首的空格退格一次删一个',
    doc: '甲乙', cursor: () => [0], type: '   ', keys: ['Backspace', 'Backspace'],
    expect: ' 甲乙', expectHead: () => 1 },
  { name: '标题首字前多打空格，退格一次删一个',
    doc: '# 标题', cursor: (d) => [at(d, '标')], type: '   ', keys: ['Backspace'],
    expect: '#   标题', expectHead: (d) => at(d, '标') },
  { name: '标题多打空格后左移再向前删除，只删一个空格',
    doc: '# 标题', cursor: (d) => [at(d, '标')], type: '  ', keys: ['ArrowLeft', 'ArrowLeft', 'Delete'],
    expect: '#  标题', expectHead: () => 2 },
  { name: '隔空行的段落开头多打空格，退格一次删一个、不并到上一段',
    doc: '甲\n\n乙丙', cursor: (d) => [at(d, '乙')], type: '   ', keys: ['Backspace'],
    expect: '甲\n\n  乙丙', expectHead: (d) => at(d, '乙') },
  { name: '引用里隔空行的段落开头多打空格，退格一次删一个',
    doc: '> 甲\n>\n> 乙丙', cursor: (d) => [at(d, '乙')], type: '   ', keys: ['Backspace'],
    expect: '> 甲\n>\n>   乙丙', expectHead: (d) => at(d, '乙') },
  { name: '列表续段开头多打空格，退格一次删一个、不并到列表项',
    doc: '- 父\n\n  甲乙', cursor: (d) => [at(d, '甲')], type: '   ', keys: ['Backspace'],
    expect: '- 父\n\n    甲乙', expectHead: (d) => at(d, '甲') },
  { name: '有序项多打空格后在正文前回车，新项标记后只带一个空格',
    doc: '1. 甲', cursor: (d) => [at(d, '甲')], type: '   ', keys: ['Enter'],
    expect: '1.    \n2. 甲', expectHead: (d) => at(d, '甲') },
  { name: '无序项在多打的空格中间回车，光标后的空格跟到新项',
    doc: '- 甲', cursor: (d) => [at(d, '甲')], type: '   ', keys: ['ArrowLeft', 'Enter'],
    expect: '-   \n-  甲', expectHead: (d) => at(d, '甲') - 1 },
  { name: '引用在多打的空格中间回车，新段落不叠成缩进代码',
    doc: '> 甲', cursor: (d) => [at(d, '甲')], type: '   ', keys: ['ArrowLeft', 'Enter'],
    expect: '>   \n>\n>  甲', expectHead: (d) => at(d, '甲') - 1 },
  // 续行正文前的空白不产生缩进：在这段空白里回车按行首断开，空白不带到新项、新段落，否则会叠成缩进代码。
  { name: '列表续行多打空格，行首回车，新项不变缩进代码',
    doc: '- 父\n        续行', cursor: (d) => [at(d, '续')], keys: ['Home', 'Enter'],
    expect: '- 父\n- 续行', expectHead: (d) => at(d, '续') },
  { name: '列表续行多打空格，正文前回车，空白不带到新项',
    doc: '- 父\n        续行', cursor: (d) => [at(d, '续')], keys: ['Enter'],
    expect: '- 父\n- 续行', expectHead: (d) => at(d, '续') },
  { name: '列表续行多打空格，在空白中间回车，按行首断开',
    doc: '- 父\n        续行', cursor: (d) => [at(d, '续') - 4], keys: ['Enter'],
    expect: '- 父\n- 续行', expectHead: (d) => at(d, '续') },
  { name: '列表续行多打空格，上一行末尾回车，新项不变缩进代码',
    doc: '- 父\n        续行', cursor: (d) => [at(d, '父') + 1], keys: ['Enter'],
    expect: '- 父\n- 续行', expectHead: (d) => at(d, '续') },
  { name: '有序续行多打空格，行首回车，新项不变缩进代码',
    doc: '1. 父\n         续行', cursor: (d) => [at(d, '续')], keys: ['Home', 'Enter'],
    expect: '1. 父\n2. 续行', expectHead: (d) => at(d, '续') },
  { name: '两个制表符缩进的续行，行首回车，新项不带制表符',
    doc: '- 父\n\t\t续行', cursor: (d) => [at(d, '续')], keys: ['Home', 'Enter'],
    expect: '- 父\n- 续行', expectHead: (d) => at(d, '续') },
  { name: '引用续行多打空格，行首回车，新段落不变缩进代码',
    doc: '> 父\n>       续行', cursor: (d) => [at(d, '续')], keys: ['Home', 'Enter'],
    expect: '> 父\n>\n> 续行', expectHead: (d) => at(d, '续') },
  { name: '引用续行多打空格，正文前回车，空白不带到新段落',
    doc: '> 父\n>       续行', cursor: (d) => [at(d, '续')], keys: ['Enter'],
    expect: '> 父\n>\n> 续行', expectHead: (d) => at(d, '续') },
  { name: '引用续行多打空格，上一行末尾回车，新段落不变缩进代码',
    doc: '> 父\n>       续行', cursor: (d) => [at(d, '父') + 1], keys: ['Enter'],
    expect: '> 父\n>\n> 续行', expectHead: (d) => at(d, '续') },
  { name: '段落续行多打空格，行首回车，新段落不变缩进代码',
    doc: '甲\n      乙', cursor: (d) => [at(d, '乙')], keys: ['Home', 'Enter'],
    expect: '甲\n\n乙', expectHead: (d) => at(d, '乙') },
  { name: '段落续行多打空格，正文前回车，空白不带到新段落',
    doc: '甲\n      乙', cursor: (d) => [at(d, '乙')], keys: ['Enter'],
    expect: '甲\n\n乙', expectHead: (d) => at(d, '乙') },
  { name: '段落续行多打空格，上一行末尾回车，新段落不变缩进代码',
    doc: '甲\n      乙', cursor: (d) => [at(d, '甲') + 1], keys: ['Enter'],
    expect: '甲\n\n乙', expectHead: (d) => at(d, '乙') },
  { name: '任务项续行多打空格，Home 停在列表缩进后、多打的空格照常显示',
    doc: '- [ ] 父\n        续行', cursor: (d) => [at(d, '续')], keys: ['Home'],
    expect: '- [ ] 父\n        续行', expectHead: (d) => at(d, '续') - 6 },
  { name: '任务项续行多打空格，行首回车，新任务不变缩进代码',
    doc: '- [ ] 父\n        续行', cursor: (d) => [at(d, '续')], keys: ['Home', 'Enter'],
    expect: '- [ ] 父\n- [ ] 续行', expectHead: (d) => at(d, '续') },
  // 列表项的第二段及以后：回车在同一项里新起一段，不拆出新项；项里的空段上再回车才新起一项。
  { name: '续段开头回车，同一项里上方多一个空段、光标留在原处',
    doc: '- 父\n\n  续段\n- 乙', cursor: (d) => [at(d, '续')], keys: ['Enter'],
    expect: '- 父\n\n  \n\n  续段\n- 乙', expectHead: (d) => at(d, '续') },
  { name: '续段中间回车，同一项里拆成两段',
    doc: '- 父\n\n  续段\n- 乙', cursor: (d) => [at(d, '段')], keys: ['Enter'],
    expect: '- 父\n\n  续\n\n  段\n- 乙', expectHead: (d) => at(d, '段') },
  { name: '续段末尾回车，同一项里新起空段',
    doc: '- 父\n\n  续段\n- 乙', cursor: (d) => [at(d, '段') + 1], keys: ['Enter'],
    expect: '- 父\n\n  续段\n\n  \n- 乙', expectHead: (d) => at(d, '\n- 乙') },
  { name: '续段末尾回车两次，空段变成新项',
    doc: '- 父\n\n  续段\n- 乙', cursor: (d) => [at(d, '段') + 1], keys: ['Enter', 'Enter'],
    expect: '- 父\n\n  续段\n\n- \n- 乙', expectHead: (d) => at(d, '\n- 乙') },
  { name: '有序续段末尾回车两次，新项续号、后面的项顺延',
    doc: '1. 父\n\n   续段\n2. 乙', cursor: (d) => [at(d, '段') + 1], keys: ['Enter', 'Enter'],
    expect: '1. 父\n\n   续段\n\n2. \n3. 乙', expectHead: (d) => at(d, '\n3. 乙') },
  { name: '引用里的列表续段末尾回车两次，新项留在引用里',
    doc: '> - 甲\n>\n>   续段', cursor: (d) => [d.length], keys: ['Enter', 'Enter'],
    expect: '> - 甲\n>\n>   续段\n>\n> - ', expectHead: (d) => d.length },
  { name: '续段软换行的行首回车，断成两段、不留空白行',
    doc: '- 父\n\n  续段\n  次行\n- 乙', cursor: (d) => [at(d, '次')], keys: ['Enter'],
    expect: '- 父\n\n  续段\n\n  次行\n- 乙', expectHead: (d) => at(d, '次') },
  { name: '续段软换行的上一行末尾回车，断成两段',
    doc: '- 父\n\n  续段\n  次行\n- 乙', cursor: (d) => [at(d, '段') + 1], keys: ['Enter'],
    expect: '- 父\n\n  续段\n\n  次行\n- 乙', expectHead: (d) => at(d, '次') },
  { name: '续段多打的空格里回车，新段落不带这些空格',
    doc: '- 父\n\n    续段', cursor: (d) => [at(d, '续')], keys: ['Enter'],
    expect: '- 父\n\n    \n\n  续段', expectHead: (d) => at(d, '续') },
  // 制表符缩进的续行：跨过正文列的那个制表符整个属于列表缩进，藏起来、光标停在它后面。
  { name: '制表符缩进的续行，Home 停在制表符后面',
    doc: '1. 父\n\t续行\n2. 乙', cursor: (d) => [at(d, '行')], keys: ['Home'],
    expect: '1. 父\n\t续行\n2. 乙', expectHead: (d) => at(d, '续') },
  { name: '制表符缩进的续行，行首退格并回上一行、不拆散列表',
    doc: '1. 父\n\t续行\n2. 乙', cursor: (d) => [at(d, '续')], keys: ['Backspace'],
    expect: '1. 父续行\n2. 乙', expectHead: (d) => at(d, '续') },
  { name: '制表符缩进的续段，行首退格和上一段合并、不掉出列表',
    doc: '- 父\n\n\t续段\n- 乙', cursor: (d) => [at(d, '续')], keys: ['Backspace'],
    expect: '- 父续段\n- 乙', expectHead: (d) => at(d, '续') },
  { name: '代码块行首缩进退格仍按缩进单位删',
    doc: '```\n    代码\n```', cursor: (d) => [at(d, '代码')], keys: ['Backspace'],
    expect: '```\n  代码\n```', expectHead: (d) => at(d, '代码') },
  { name: '正文选中文字按 Tab 替换选区，不在行首加空格',
    doc: '正文内容', cursor: (d) => [at(d, '内容') + 2, at(d, '内容')], keys: ['Tab'],
    expect: '正文\t', expectHead: (d) => d.length },
  { name: '正文空行 Tab 只写制表符',
    doc: '甲\n\n乙', cursor: (d) => [at(d, '\n\n') + 1], keys: ['Tab'],
    expect: '甲\n\t\n乙', expectHead: (d) => at(d, '\t') + 1 },
  { name: '列表首项选中文字按 Tab 替换选区',
    doc: '- 甲乙丙', cursor: (d) => [at(d, '乙'), at(d, '丙')], keys: ['Tab'],
    expect: '- 甲\t丙', expectHead: (d) => at(d, '丙') },
  { name: '只有一个空子项时 Tab 在正文插入制表符', doc: '1. 测试\n   1. ', cursor: (d) => [d.length], keys: ['Tab'], expect: '1. 测试\n   1. \t', expectHead: (d) => d.length },
  { name: '缩进已经是四个空格的空子项也能插入制表符', doc: '1. 测试\n    1. ', cursor: (d) => [d.length], keys: ['Tab'], expect: '1. 测试\n    1. \t', expectHead: (d) => d.length },
  { name: '有同级前驱的空子项仍然用 Tab 缩进整项', doc: '1. 甲\n    1. 乙\n    2. ', cursor: (d) => [d.length], keys: ['Tab'], expect: '1. 甲\n    1. 乙\n        1. ', expectHead: (d) => d.length },
  { name: '空子项输入制表缩进后 Shift+Tab 提升项的层级', doc: '1. 甲\n   1. ', cursor: (d) => [d.length], keys: ['Tab', ['Tab', 8]], expect: '1. 甲\n2. \t', expectHead: (d) => d.length },
  { name: '有序列表隔空行仍能缩进到前一项', doc: '1. 甲\n\n2. 乙', cursor: (d) => [d.length], keys: ['Tab'], expect: '1. 甲\n\n    1. 乙', expectHead: (d) => d.length },
  { name: '隔空行的孙项反向 Tab 只退一级并续号', doc: '1. 甲\n   1. 乙\n\n       1. 丙', cursor: (d) => [d.length], keys: [['Tab', 8]], expect: '1. 甲\n   1. 乙\n\n   2. 丙', expectHead: (d) => d.length },
  { name: '无序列表隔空行仍能缩进到前一项', doc: '- 甲\n\n- 乙', cursor: (d) => [d.length], keys: ['Tab'], expect: '- 甲\n\n  - 乙', expectHead: (d) => d.length },
  { name: '无序子项行尾连续 Tab 不把父项的数字续行当成上级',
    doc: '- 父项\n  3. 普通数字\n  - 子项\n    > 引用', cursor: (d) => [at(d, '子项') + 2], keys: ['Tab', 'Tab', 'Tab'],
    expect: '- 父项\n  3. 普通数字\n  - 子项\t\t\t\n    > 引用', expectHead: (d) => at(d, '子项') + 5 },
  { name: '多选有序子项 Tab 不把父项的数字续行当成上级',
    doc: '- 父项\n  3. 普通数字\n  1. 子甲\n  2. 子乙\n     > 引用',
    cursor: (d) => [at(d, '子甲'), at(d, '子乙') + 2], keys: ['Tab'],
    expect: '- 父项\n  3. 普通数字\n  1. 子甲\n  2. 子乙\n     > 引用', expectHead: (d) => at(d, '子乙') + 2 },
  { name: '同级前项带数字续行时 Tab 仍随子项移动内层引用',
    doc: '- 父项\n  - 兄项\n    3. 普通数字\n  - 子项\n    > 引用', cursor: (d) => [at(d, '子项') + 2], keys: ['Tab'],
    expect: '- 父项\n  - 兄项\n    3. 普通数字\n    - 子项\n      > 引用', expectHead: (d) => at(d, '子项') + 2 },
  { name: '无序空子项的 Tab 保持外层引用', doc: '> > - 甲\n> >   - ', cursor: (d) => [d.length], keys: ['Tab', 'Tab', 'Tab'], expect: '> > - 甲\n> >   - \t\t\t', expectHead: (d) => d.length },
  { name: '多行选区按 Tab 批量缩进且不删选区变制表符', doc: '1. 甲\n2. 乙\n3. 丙', cursor: (d) => [at(d, '乙'), d.length], keys: ['Tab'], expect: '1. 甲\n    1. 乙\n    2. 丙' },
  { name: '多选 Tab 保留选区内的独立段落和列表', doc: '1. 甲\n2. 乙\n\n正文\n\n- 丙',
    cursor: (d) => [at(d, '乙'), d.length], keys: ['Tab'], expect: '1. 甲\n    1. 乙\n\n正文\n\n- 丙' },
  { name: '多选 Shift+Tab 按真实父项退一级，保留子项内引用的缩进', doc: '100. 父\n     - 子甲\n       > 引文\n     - 子乙',
    cursor: (d) => [at(d, '子甲'), d.length], keys: [['Tab', 8]], expect: '100. 父\n- 子甲\n  > 引文\n- 子乙' },
  { name: '有序列表 Shift+Enter 项内软换行对齐正文', doc: '1. 甲', cursor: (d) => [d.length], keys: [['Enter', 8]], expect: '1. 甲\n   ', expectHead: (d) => d.length },
  { name: '圆括号有序列表 1) 续行保持圆括号', doc: '1) 甲\n2) 乙', cursor: (d) => [d.length], keys: ['Enter'], expect: '1) 甲\n2) 乙\n3) ', expectHead: (d) => d.length },
  // 光标导航守护：Home / ArrowLeft / ArrowRight 绝不落进 `1.` 内部或左边
  { name: '有序项 Home 落在正文首字前不落 1. 左边', doc: '1. 甲乙', cursor: (d) => [d.length], keys: ['Home'], expect: '1. 甲乙', expectHead: (d) => at(d, '甲') },
  { name: '有序项首字前按左键直达上一行末不卡前缀', doc: '1. 甲\n2. 乙', cursor: (d) => [at(d, '乙')], keys: ['ArrowLeft'], expect: '1. 甲\n2. 乙', expectHead: (d) => at(d, '\n2. 乙') },
  { name: '上一行末按右键一步跨过 2. 落正文首字前', doc: '1. 甲\n2. 乙', cursor: (d) => [at(d, '\n2. 乙')], keys: ['ArrowRight'], expect: '1. 甲\n2. 乙', expectHead: (d) => at(d, '乙') },
  { name: '有序首项首字前按左键停在正文首字前不左越', doc: '1. 甲', cursor: (d) => [at(d, '甲')], keys: ['ArrowLeft'], expect: '1. 甲', expectHead: (d) => at(d, '甲') },
  // 刚敲 `1.` 尚未敲空格不能被提前改成上一条续号，也不能跨顶格段落续号（2026-11-11）
  { name: '敲 1. 未敲空格不提前续号', doc: '1. 甲\n2. 乙\n1', cursor: (d) => [d.length], type: '.', expect: '1. 甲\n2. 乙\n1.' },
  { name: '隔着顶格普通段落新起 1. 不跨段续号', doc: '1. 甲\n2. 乙\n普通段落\n1.', cursor: (d) => [d.length], type: ' 新表', expect: '1. 甲\n2. 乙\n普通段落\n1. 新表' },
  { name: '退出列表顶格打字后再回车不补缩进', doc: '- 甲\n普通段落', cursor: (d) => [d.length], keys: ['Enter'], expect: '- 甲\n普通段落\n', expectHead: (d) => d.length },
  // 引用套列表（2026-11-11）：Tab / Shift+Tab / 退格 / 空行退出都必须认行首 `> `
  { name: '引用内列表 Tab 缩进落在 > 后不炸代码块', doc: '> - 甲\n> - 乙', cursor: (d) => [at(d, '乙')], keys: ['Tab'], expect: '> - 甲\n>   - 乙', expectHead: (d) => at(d, '乙') },
  { name: '松散列表 Tab 移动整段内层引用', doc: '- 甲\n\n- > 乙\n  > 丙\n  >\n  > 丁',
    cursor: (d) => [at(d, '乙')], keys: ['Tab'], expect: '- 甲\n\n  - > 乙\n    > 丙\n    >\n    > 丁', expectHead: (d) => at(d, '乙') },
  { name: '外层引用内多行 Tab 移动列表项及未选完的内层引用', doc: '> - 甲\n> - > 乙\n>   > 丙\n>   > 丁',
    cursor: (d) => [at(d, '乙'), at(d, '丙')], keys: ['Tab'], expect: '> - 甲\n>   - > 乙\n>     > 丙\n>     > 丁' },
  { name: 'Shift+Tab 将内层引用随列表退一层', doc: '- 甲\n\n  - > 乙\n    > 丙',
    cursor: (d) => [at(d, '乙')], keys: [['Tab', 8]], expect: '- 甲\n\n- > 乙\n  > 丙', expectHead: (d) => at(d, '乙') },
  { name: '同行有序列表中的引用回车新起引用段落', doc: '1. > 甲乙\n2. 丙', cursor: (d) => [at(d, '乙')], keys: ['Enter'],
    expect: '1. > 甲\n   >\n   > 乙\n2. 丙', expectHead: (d) => at(d, '乙') },
  { name: '引用内二级列表 Shift+Tab 退回一级', doc: '> - 甲\n>   - 乙', cursor: (d) => [at(d, '乙')], keys: [['Tab', 8]], expect: '> - 甲\n> - 乙', expectHead: (d) => at(d, '乙') },
  // Shift+Tab 按结构退出容器（2026-12-01）：每按一次只剥掉光标所在块最里面的一层容器。
  { name: 'Shift+Tab 列表里的引用先退出列表', doc: '- 第1层\n  > 引用', cursor: (d) => [at(d, '引用') + 2], keys: [['Tab', 8]], expect: '- 第1层\n> 引用' },
  { name: 'Shift+Tab 退出列表的引用再按一次去掉引用，和上一项隔开', doc: '- 第1层\n  > 引用', cursor: (d) => [at(d, '引用') + 2], keys: [['Tab', 8], ['Tab', 8]], expect: '- 第1层\n\n引用' },
  { name: 'Shift+Tab 二层列表里的引用逐层退出', doc: '- 一\n  - 二\n    > 引用', cursor: (d) => [at(d, '引用') + 2], keys: [['Tab', 8]], expect: '- 一\n  - 二\n  > 引用' },
  { name: 'Shift+Tab 二层列表里的引用退到顶层', doc: '- 一\n  - 二\n    > 引用', cursor: (d) => [at(d, '引用') + 2], keys: [['Tab', 8], ['Tab', 8]], expect: '- 一\n  - 二\n> 引用' },
  { name: 'Shift+Tab 二层列表里的引用最后去掉引用', doc: '- 一\n  - 二\n    > 引用', cursor: (d) => [at(d, '引用') + 2], keys: [['Tab', 8], ['Tab', 8], ['Tab', 8]], expect: '- 一\n  - 二\n\n引用' },
  { name: 'Shift+Tab 引用里列表中的引用退出列表仍在外层引用里', doc: '> - 引用里的列表\n>\n>   > 内引', cursor: (d) => [at(d, '内引') + 2], keys: [['Tab', 8]], expect: '> - 引用里的列表\n>\n> > 内引' },
  { name: 'Shift+Tab 引用里列表中的引用逐层去掉引用', doc: '> - 引用里的列表\n>\n>   > 内引', cursor: (d) => [at(d, '内引') + 2], keys: [['Tab', 8], ['Tab', 8], ['Tab', 8]], expect: '> - 引用里的列表\n\n内引' },
  { name: 'Shift+Tab 整块引用一起退出列表', doc: '- 第1层列表项\n  > 外层\n  >\n  > > 内层\n  >\n  > 末段', cursor: (d) => [at(d, '内层') + 2], keys: [['Tab', 8]], expect: '- 第1层列表项\n> 外层\n>\n> > 内层\n>\n> 末段' },
  { name: 'Shift+Tab 嵌套引用每次只退一层', doc: '- 第1层列表项\n  > 外层\n  >\n  > > 内层\n  >\n  > 末段', cursor: (d) => [at(d, '内层') + 2], keys: [['Tab', 8], ['Tab', 8], ['Tab', 8]], expect: '- 第1层列表项\n> 外层\n\n内层\n\n> 末段' },
  { name: 'Shift+Tab 引用之后同一项的内容随引用移出', doc: '- 一项\n  > 引用\n\n  引用后的段落\n- 二项', cursor: (d) => [at(d, '引用') + 2], keys: [['Tab', 8]], expect: '- 一项\n> 引用\n\n引用后的段落\n\n- 二项' },
  { name: 'Shift+Tab 二层项的引用落在该项之后、后续同级项之前', doc: '- 一层\n  - 二层甲\n    > 引用\n  - 二层乙', cursor: (d) => [at(d, '引用') + 2], keys: [['Tab', 8]], expect: '- 一层\n  - 二层甲\n  > 引用\n\n  - 二层乙' },
  { name: 'Shift+Tab 二层项的引用退出外层时后续同级项跟着出来', doc: '- 一层\n  - 二层甲\n    > 引用\n  - 二层乙', cursor: (d) => [at(d, '引用') + 2], keys: [['Tab', 8], ['Tab', 8]], expect: '- 一层\n  - 二层甲\n> 引用\n\n- 二层乙' },
  { name: 'Shift+Tab 引用中间一段移出，引用断成两块', doc: '> 第一段\n>\n> 中间段\n>\n> 最后段', cursor: (d) => [at(d, '中间段') + 3], keys: [['Tab', 8]], expect: '> 第一段\n\n中间段\n\n> 最后段' },
  { name: 'Shift+Tab 引用第一段移出', doc: '> 第一段\n>\n> 中间段', cursor: (d) => [at(d, '第一段') + 3], keys: [['Tab', 8]], expect: '第一段\n\n> 中间段' },
  { name: 'Shift+Tab 软换行的整段一起移出引用', doc: '> 软1\n> 软2\n> 软3', cursor: (d) => [at(d, '软2') + 2], keys: [['Tab', 8]], expect: '软1\n软2\n软3' },
  { name: 'Shift+Tab 两层引用只退最内层', doc: '> 外\n>\n> > 内\n>\n> 尾', cursor: (d) => [at(d, '内') + 1], keys: [['Tab', 8]], expect: '> 外\n>\n> 内\n>\n> 尾' },
  { name: 'Shift+Tab 移到顶层的段落再按不变', doc: '> 段', cursor: (d) => [at(d, '段') + 1], keys: [['Tab', 8], ['Tab', 8]], expect: '段' },
  { name: 'Shift+Tab 顶层列表中间项变成段落，列表拆成两张', doc: '- 甲\n- 乙\n- 丙', cursor: (d) => [at(d, '乙') + 1], keys: [['Tab', 8]], expect: '- 甲\n\n乙\n\n- 丙' },
  { name: 'Shift+Tab 顶层列表首项变成段落', doc: '- 甲\n- 乙', cursor: (d) => [at(d, '甲') + 1], keys: [['Tab', 8]], expect: '甲\n\n- 乙' },
  { name: 'Shift+Tab 顶层待办项变成段落', doc: '- [ ] 甲', cursor: (d) => [at(d, '甲') + 1], keys: [['Tab', 8]], expect: '甲' },
  { name: 'Shift+Tab 引用里的顶层列表项变成引用段落', doc: '> - 第一项\n> - 第二项', cursor: (d) => [at(d, '第二项') + 3], keys: [['Tab', 8]], expect: '> - 第一项\n>\n> 第二项' },
  { name: 'Shift+Tab 引用里列表项变成段落后再移出引用', doc: '> - 第一项\n> - 第二项', cursor: (d) => [at(d, '第二项') + 3], keys: [['Tab', 8], ['Tab', 8]], expect: '> - 第一项\n\n第二项' },
  { name: 'Shift+Tab 引用里列表项的内层引用随项一起出来', doc: '> - 引用里的列表\n>\n>   > 内引', cursor: (d) => [at(d, '引用里的列表') + 6], keys: [['Tab', 8]], expect: '> 引用里的列表\n>\n> > 内引' },
  { name: 'Shift+Tab 列表项挂的代码块随项一起退出', doc: '- 一层\n\n  ```js\n  const a = 1\n  ```\n\n- 下一项', cursor: (d) => [at(d, '一层') + 2], keys: [['Tab', 8]], expect: '一层\n\n```js\nconst a = 1\n```\n\n- 下一项' },
  { name: 'Shift+Tab 列表项挂的引用和子列表随项一起退出', doc: '- 一层\n  > 引用\n  - 子项\n- 下一项', cursor: (d) => [at(d, '一层') + 2], keys: [['Tab', 8]], expect: '一层\n> 引用\n- 子项\n\n- 下一项' },
  { name: 'Shift+Tab 以围栏开头的列表项去掉标记，代码块整块退出', doc: '- ```js\n  // 代码\n  ```\n- 下一项', cursor: (d) => [at(d, '```js') + 5], keys: [['Tab', 8]], expect: '```js\n// 代码\n```\n\n- 下一项' },
  { name: 'Shift+Tab 列表里引用中的列表项先变成段落', doc: '- 第1层列表项\n  > 前段\n  >\n  > - 甲\n  > - 乙\n  >\n  > 后段', cursor: (d) => [at(d, '甲') + 1], keys: [['Tab', 8]], expect: '- 第1层列表项\n  > 前段\n  >\n  > 甲\n  >\n  > - 乙\n  >\n  > 后段' },
  { name: 'Shift+Tab 列表里引用中的列表项依次退出列表和引用', doc: '- 第1层列表项\n  > 前段\n  >\n  > - 甲\n  > - 乙\n  >\n  > 后段', cursor: (d) => [at(d, '甲') + 1], keys: [['Tab', 8], ['Tab', 8], ['Tab', 8]], expect: '- 第1层列表项\n> 前段\n\n甲\n\n> - 乙\n>\n> 后段' },
  { name: 'Shift+Tab 引用里的代码内部不移出引用', doc: '> ```\n> code\n> ```', cursor: (d) => [at(d, 'code') + 4], keys: [['Tab', 8]], expect: '> ```\n> code\n> ```' },
  { name: 'Shift+Tab 列表里的代码内部不移出列表', doc: '- 甲\n\n  ```\n  code\n  ```', cursor: (d) => [at(d, 'code') + 4], keys: [['Tab', 8]], expect: '- 甲\n\n  ```\n  code\n  ```' },
  { name: 'Shift+Tab 有序列表中间项变成段落，下半张从 1 起', doc: '1. 甲\n2. 乙\n3. 丙', cursor: (d) => [at(d, '乙') + 1], keys: [['Tab', 8]], expect: '1. 甲\n\n乙\n\n1. 丙' },
  { name: 'Shift+Tab 有序列表里的引用移出后，后续项从 1 起', doc: '1. 一项\n   > 引用\n2. 二项', cursor: (d) => [at(d, '引用') + 2], keys: [['Tab', 8]], expect: '1. 一项\n> 引用\n\n1. 二项' },
  { name: 'Shift+Tab 标记同一行的引用是顶层项本身，去掉列表标记', doc: '- > 乙\n- 丙', cursor: (d) => [at(d, '乙') + 1], keys: [['Tab', 8]], expect: '> 乙\n\n- 丙' },
  { name: 'Shift+Tab 撤销一次回到原样', doc: '> 第一段\n>\n> 中间段\n>\n> 最后段', cursor: (d) => [at(d, '中间段')], keys: [['Tab', 8], ['KeyZ', 4]], expect: '> 第一段\n>\n> 中间段\n>\n> 最后段' },
  { name: '引用内二级列表首字前退格退回一级', doc: '> - 甲\n>   - 乙', cursor: (d) => [at(d, '乙')], keys: ['Backspace'], expect: '> - 甲\n> - 乙', expectHead: (d) => at(d, '乙') },
  { name: '引用内一级列表首字前退格拆标记保留引用、对齐上一项正文', doc: '> - 甲\n> - 乙', cursor: (d) => [at(d, '乙')], keys: ['Backspace'], expect: '> - 甲\n>\n>   乙', expectHead: (d) => at(d, '乙') },
  { name: '引用内待办方框后退格只拆框保留 > - ', doc: '> - [ ] 甲', cursor: (d) => [at(d, '甲')], keys: ['Backspace'], expect: '> - 甲', expectHead: (d) => at(d, '甲') },
  { name: '引用内空列表项回车退回空引用行', doc: '> - 甲\n> - ', cursor: (d) => [d.length], keys: ['Enter'], expect: '> - 甲\n>\n> ' },
  { name: '空的第三层引用回车只退出一层', doc: '> > 甲\n> >\n> > > ', cursor: (d) => [d.length], keys: ['Enter'], expect: '> > 甲\n> >\n> > ', expectHead: (d) => d.length },
  { name: '紧排的嵌套引用回车只删内层标记', doc: '>>甲\n>>\n>> ', cursor: (d) => [d.length], keys: ['Enter'],
    expect: '>>甲\n>\n> ', expectHead: (d) => d.length },
  { name: '退出前一个可编辑引用空段保留后一个空段的引用标记', doc: '> 甲\n>\n> \n>\n> \n>\n> 乙',
    cursor: () => [8], keys: ['Enter', ['KeyZ', process.platform === 'darwin' ? 4 : 2], ['KeyZ', process.platform === 'darwin' ? 12 : 10]],
    expect: '> 甲\n\n\n\n> \n>\n> 乙', expectHead: () => 5 },
  { name: '退出列表内空引用保留相邻独立引用的空段', doc: '- 甲\n  > 乙\n  >\n  > \n> \n> 丙',
    cursor: (d) => [at(d, '  > \n') + 4], keys: ['Enter'], expect: '- 甲\n  > 乙\n\n  \n> \n> 丙',
    expectHead: (d) => at(d, '  \n') + 2 },
  { name: '顶格懒续行回车保留列表前可输入的普通空段', doc: '- 甲\n续行\n- 乙', cursor: (d) => [at(d, '续行') + 2],
    keys: ['Enter'], expect: '- 甲\n续行\n\n\n\n- 乙', expectHead: (d) => at(d, '续行') + 4 },
  { name: '引用内顶格懒续行回车仍留在引用正文列', doc: '> - 甲\n> 续行\n> - 乙', cursor: (d) => [at(d, '续行') + 2],
    keys: ['Enter'], expect: '> - 甲\n> 续行\n>\n> \n> - 乙', expectHead: (d) => at(d, '> \n') + 2 },
  { name: '第三层空子引用退格只退到上一层，保留段落', doc: '> > 甲\n> >\n> > > ', cursor: (d) => [d.length], keys: ['Backspace'], expect: '> > 甲\n> >\n> > ', expectHead: (d) => d.length },
  { name: '省略标记的两层引用续行回车保留深度', doc: '> > 甲\n乙', cursor: (d) => [d.length], keys: ['Enter'], expect: '> > 甲\n乙\n> >\n> > ', expectHead: (d) => d.length },
  { name: '列表内空引用回车退出到列表里的续段', doc: '- 甲\n  > 乙\n  > ', cursor: (d) => [d.length], keys: ['Enter'], expect: '- 甲\n  > 乙\n\n  ', expectHead: (d) => d.length },
  { name: '引用里列表的空子引用退出后仍在列表正文', doc: '> - 甲\n>   > 乙\n>   > ', cursor: (d) => [d.length], keys: ['Enter'], expect: '> - 甲\n>   > 乙\n>\n>   ', expectHead: (d) => d.length },
  { name: '空引用行单次回车直接退出引用', doc: '> 甲\n> ', cursor: (d) => [d.length], keys: ['Enter'], expect: '> 甲\n', expectHead: (d) => d.length }
]

async function main() {
  writeFileSync(join(WORK, 'list.md'), '占位\n', 'utf8')
  const child = spawn('npx', ['electron', 'scripts/offscreen-window.cjs', join(WORK, 'list.md'),
    `--user-data-dir=${udd}`, '--remote-debugging-port=0'
  ], { cwd: join(import.meta.dirname, '..'), stdio: 'ignore', detached: true })

  try {
    const port = await waitForDebugPort(udd, child)
    const page = await waitTarget(port, (t) => t.type === 'page' && /index\.html/.test(t.url))
    const renderer = await connect(page.webSocketDebuggerUrl)
    // 窗口在屏幕外、又交出了键盘焦点：不开焦点模拟，键盘事件落不到编辑器上
    await renderer.send('Emulation.setFocusEmulationEnabled', { enabled: true })
    await renderer.send('Page.bringToFront')

    let ready = false
    for (let i = 0; i < 80; i++) {
      if (await evaluate(renderer, `!!${VIEW}`)) { ready = true; break }
      await sleep(250)
    }
    check('编辑器已就绪', ready, '拿不到编辑器视图，先 npm run build')
    if (!ready) {
      reportChecks()
      return
    }

    const docOf = () => evaluate(renderer, `${VIEW}.state.doc.toString()`)
    const headOf = () => evaluate(renderer, `${VIEW}.state.selection.main.head`)
    const setDoc = (text) => evaluate(renderer, `${VIEW}.dispatch({ changes: { from: 0, to: ${VIEW}.state.doc.length, insert: ${JSON.stringify(text)} }, selection: { anchor: 0 } })`)
    const setCursor = (anchor, head) => evaluate(renderer, `${VIEW}.dispatch({ selection: { anchor: ${anchor}, head: ${head ?? anchor} }, scrollIntoView: true })`)

    // 先真点一下正文：窗口在屏幕外、又没拿到系统焦点时，键盘事件不会落到编辑器
    const box = JSON.parse(await evaluate(renderer, `(() => {
      const r = document.querySelector('#editor .cm-content').getBoundingClientRect()
      return JSON.stringify({ x: Math.round(r.left + 40), y: Math.round(r.top + 12) })
    })()`))
    let focused = false
    for (let i = 0; i < 6 && !focused; i++) {
      for (const type of ['mousePressed', 'mouseReleased']) {
        await renderer.send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 })
      }
      await sleep(300)
      focused = await evaluate(renderer, `!!${VIEW}.hasFocus`)
    }
    check('编辑器拿到焦点', focused === true, String(focused))

    for (const s of scenarios) {
      await setDoc(s.doc)
      const [anchor, head] = s.cursor(s.doc)
      await setCursor(anchor, head)
      if (s.type) {
        await renderer.send('Input.insertText', { text: s.type })
        await sleep(160)
      }
      for (const key of s.keys ?? []) {
        if (Array.isArray(key)) await press(renderer, key[0], key[1])
        else await press(renderer, key)
      }
      const doc = await docOf()
      if (s.observe !== undefined) {
        // 观察项只记录，不判分：这里的行为还没定成契约
        console.log(`· ${s.name}  →  ${JSON.stringify(doc)}`)
        continue
      }
      const caret = await headOf()
      const headOk = !s.expectHead || caret === s.expectHead(doc)
      const anchorOk = !s.expectAnchor || await evaluate(renderer, `${VIEW}.state.selection.main.anchor`) === s.expectAnchor(doc)
      check(s.name, doc === s.expect && headOk && anchorOk,
        `得到 ${JSON.stringify(doc)} 光标 ${caret}，期望 ${JSON.stringify(s.expect)}${s.expectHead ? ` 光标 ${s.expectHead(doc)}` : ''}`)
    }

    // 删掉段首 Tab 后，磁盘上的原文也不能多出保护字符；撤销一步回到删除前，重做再删干净。
    const savedText = async (want) => {
      let text = null
      for (let i = 0; i < 40; i++) {
        await sleep(150)
        text = readFileSync(join(WORK, 'list.md'), 'utf8')
        if (text === want && !(await evaluate(renderer, "!!document.querySelector('.tab-entry.active.dirty')"))) break
      }
      return text
    }
    const undoMod = process.platform === 'darwin' ? 4 : 2
    const redo = () => process.platform === 'darwin' ? press(renderer, 'ShiftKeyZ', 12) : press(renderer, 'KeyZ', 10)
    const guardPaths = [
      { name: 'Tab、←、Delete', keys: ['Tab', 'ArrowLeft', 'Delete'], tabs: 1, after: '测试正文。' },
      { name: 'Tab、Shift+←、Backspace', keys: ['Tab', ['ArrowLeft', 8], 'Backspace'], tabs: 1, after: '测试正文。' },
      { name: '两个 Tab 后 ←、Delete', keys: ['Tab', 'Tab', 'ArrowLeft', 'Delete'], tabs: 2, after: '​\t测试正文。' },
    ]
    for (const path of guardPaths) {
      await setDoc('测试正文。')
      await setCursor(0)
      for (const key of path.keys) Array.isArray(key) ? await press(renderer, key[0], key[1]) : await press(renderer, key)
      const edited = await docOf()
      const saved = await savedText(path.after)
      await press(renderer, 'KeyZ', undoMod)
      const undone = await docOf()
      await redo()
      const redone = await docOf()
      const resaved = await savedText(path.after)
      const beforeDelete = '​' + '\t'.repeat(path.tabs) + '测试正文。'
      check(`${path.name}：保存原文、撤销、重做都与编辑器一致`,
        edited === path.after && saved === path.after && undone === beforeDelete && redone === path.after && resaved === path.after,
        JSON.stringify({ edited, saved, undone, redone, resaved }))
    }

    await setDoc('- 甲\n  > 乙\n  > \n> \n> 丙')
    const quoteOwners = await evaluate(renderer, `(() => {
      const view = ${VIEW}
      return [...view.dom.querySelectorAll('.cm-line.cm-md-blockquote')].map(line =>
        [view.state.doc.lineAt(view.posAtDOM(line)).number, line.classList.contains('cm-md-quote-in-list')])
    })()`)
    check('相邻列表内和顶层引用分别保有自己的可编辑空行',
      JSON.stringify(quoteOwners) === JSON.stringify([[2, true], [3, true], [4, false], [5, false]]), JSON.stringify(quoteOwners))

    // 结构化 Tab 不接手的行（HTML 块等）落到兜底键位：光标处写制表符，不能整行缩进。
    await setDoc('<div>\n甲乙\n</div>')
    await setCursor(7)
    await press(renderer, 'Tab')
    const fallbackDoc = await docOf()
    check('HTML 块里 Tab 在光标处写制表符，不整行缩进', fallbackDoc === '<div>\n甲\t乙\n</div>' && await headOf() === 8, JSON.stringify(fallbackDoc))

    // 右键要一次跨过整个复选框，不是一格一格挪（含引用内的待办）
    await setDoc('- [ ] 甲')
    await setCursor(0)
    await press(renderer, 'ArrowRight')
    const head = await headOf()
    check('右键一次跨过待办方框', head === 6, `光标落在 ${head}，应在 6（甲的起点）`)

    await setDoc('> - [ ] 甲')
    await setCursor(2)
    await press(renderer, 'ArrowRight')
    const quotedTaskHead = await headOf()
    check('引用内右键一次跨过待办方框', quotedTaskHead === 8, `光标落在 ${quotedTaskHead}，应在 8（甲的起点）`)

    const quotedTaskBox = JSON.parse(await evaluate(renderer, `(() => {
      const cb = document.querySelector('#editor .cm-md-task')
      if (!cb) return 'null'
      const r = cb.getBoundingClientRect()
      return JSON.stringify({ x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) })
    })()`))
    if (quotedTaskBox) {
      for (const type of ['mousePressed', 'mouseReleased']) {
        await renderer.send('Input.dispatchMouseEvent', { type, x: quotedTaskBox.x, y: quotedTaskBox.y, button: 'left', clickCount: 1 })
      }
      await sleep(160)
    }
    check('引用内点击待办复选框切换勾选', (await docOf()) === '> - [x] 甲', `文档=${JSON.stringify(await docOf())}`)

    // --- 渲染层与 DOM 几何实测（2026-11-20 新增） ---
    const lineClassesOf = () => evaluate(renderer, `[...document.querySelectorAll('#editor .cm-line')].map((l) => l.className)`)

    const caretCoords = () => evaluate(renderer, `(() => {
      const view = ${VIEW}
      view.requestMeasure()
      const rect = view.coordsAtPos(view.state.selection.main.head)
      return rect && { left: rect.left, top: rect.top }
    })()`)
    await setDoc('1. 测试\n2. ')
    await setCursor((await docOf()).length)
    const beforeBackspace = await caretCoords()
    await press(renderer, 'Backspace')
    const afterBackspace = await caretCoords()
    check('空项退格后的续段保留横向落点和同一个视觉行位',
      !!beforeBackspace && !!afterBackspace && Math.abs(afterBackspace.left - beforeBackspace.left) < 2 &&
        afterBackspace.top >= beforeBackspace.top && afterBackspace.top - beforeBackspace.top < 14,
      JSON.stringify({ beforeBackspace, afterBackspace }))
    await renderer.send('Input.insertText', { text: '新' })
    check('退格后直接输入仍属于上一列表项', (await docOf()) === '1. 测试\n\n   新', await docOf())
    await setDoc('> - 甲\n>   > 乙\n>   > ')
    await setCursor((await docOf()).length)
    await press(renderer, 'Enter')
    const quoteExitHead = await headOf()
    const quoteExitBlank = await caretCoords()
    await renderer.send('Input.insertText', { text: '续文' })
    await setCursor(quoteExitHead)
    const quoteExitText = await caretCoords()
    check('退出引用到带外层引用的列表时，输入前后的正文起点一致',
      (await docOf()) === '> - 甲\n>   > 乙\n>\n>   续文' && !!quoteExitBlank && !!quoteExitText &&
      Math.abs(quoteExitBlank.left - quoteExitText.left) < 2 && quoteExitBlank.top === quoteExitText.top,
      JSON.stringify({ quoteExitBlank, quoteExitText }))
    await setDoc('')
    await renderer.send('Input.insertText', { text: '    7. 甲\n    9. 乙' })
    check('一次输入缩进代码不会触发自动编号', (await docOf()) === '    7. 甲\n    9. 乙', await docOf())

    const emptyChild = '\n1. 测试\n   1. '
    await setDoc(emptyChild)
    await setCursor(emptyChild.length)
    let beforeTab = await caretCoords()
    for (let count = 1; count <= 3; count++) {
      await press(renderer, 'Tab')
      const afterTab = await caretCoords()
      const doc = await docOf()
      const head = await headOf()
      const classes = (await lineClassesOf()).at(-1)
      check(`空子项第 ${count} 次按 Tab 写入制表符，光标沿原行右移`,
        doc === emptyChild + '\t'.repeat(count) && head === doc.length &&
        !!beforeTab && !!afterTab && afterTab.left > beforeTab.left && afterTab.top === beforeTab.top &&
        classes?.includes('cm-md-li-1') && !classes.includes('codeblock'),
        JSON.stringify({ doc, head, beforeTab, afterTab, classes }))
      beforeTab = afterTab
    }

    for (const [kind, sample] of [
      ['无序', '- 父项\n\n  - 子项\n    > 引用'],
      ['有序', '1. 父项\n\n   1. 子项\n      > 引用'],
    ]) {
      for (const word of ['父项', '子项']) {
        const end = at(sample, word) + word.length
        await setDoc(sample)
        await setCursor(end)
        const classes = await lineClassesOf()
        let previousCaret = await caretCoords()
        for (let count = 1; count <= 3; count++) {
          await press(renderer, 'Tab')
          const caret = await caretCoords()
          const doc = await docOf()
          const head = await headOf()
          check(`${kind}${word}行尾第 ${count} 次 Tab 写入正文，保留列表和引用层级`,
            doc === sample.slice(0, end) + '\t'.repeat(count) + sample.slice(end) && head === end + count &&
            !!caret && !!previousCaret && caret.left > previousCaret.left && caret.top === previousCaret.top &&
            JSON.stringify(await lineClassesOf()) === JSON.stringify(classes),
            JSON.stringify({ doc, head, caret, previousCaret }))
          previousCaret = caret
        }
      }
    }

    const themeClass = await evaluate(renderer, 'document.body.className')
    for (const theme of ['elegant', 'dark']) {
      await evaluate(renderer, `document.body.className = 'theme-${theme}'`)
      for (const fixture of [
        { source: '> > 内层引用\n> >\n> > 内层第二段\n> >\n> > > ', tail: '' },
        { source: '>> 内层引用\n>>\n>>>', tail: '' },
        { source: '> 甲\n> >', tail: '>' },
        { source: '> > 甲\n> > 正文 > 后面', tail: '正文 > 后面' },
      ]) {
        await setDoc(fixture.source)
        const tail = await evaluate(renderer, `document.querySelector('#editor .cm-line:last-child')?.textContent.trim()`)
        check(`${theme} 主题引用最后一行按语法渲染 ${JSON.stringify(fixture.source)}`,
          tail === fixture.tail && (await docOf()) === fixture.source,
          `显示 ${JSON.stringify(tail)}，期望 ${JSON.stringify(fixture.tail)}`)
      }
    }
    await evaluate(renderer, `document.body.className = ${JSON.stringify(themeClass)}`)

    const quoteGeometry = () => evaluate(renderer, `[...document.querySelectorAll('#editor .cm-line')].flatMap(line => {
      const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT)
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const at = node.textContent.search(/[甲乙]/)
        if (at < 0) continue
        const range = document.createRange()
        range.setStart(node, at)
        range.setEnd(node, at + 1)
        // 代码行比的是深色底的左边：代码文字在底色里还要再留一格
        const box = line.classList.contains('cm-md-codeblock')
          ? line.getBoundingClientRect().left + parseFloat(getComputedStyle(line).borderLeftWidth) + parseFloat(getComputedStyle(line, '::after').left)
          : null
        return [{ left: box ?? range.getBoundingClientRect().left, text: line.textContent }]
      }
      return []
    })`)
    for (const [name, source, aligned] of [
      ['引用的多余分隔空格不改变正文起点', '> > 甲\n>   > 乙', true],
      ['列表里的引用正文在列表正文右侧', '- 甲\n\n  > 乙', false],
      ['三层引用里代码块的底色与同层正文对齐', '> > > 甲\n> > >\n> > > \`\`\`\n> > > 乙\n> > > \`\`\`', true],
    ]) {
      await setDoc(source)
      const rows = await quoteGeometry()
      check(name, rows.length === 2 && (aligned ? Math.abs(rows[1].left - rows[0].left) < 2 : rows[1].left > rows[0].left), JSON.stringify(rows))
    }

    // 1. 普通文字下面敲 `1. `（尚未打字），空格落下那一瞬间立刻出现列表格式 `.cm-md-li-0`
    await setDoc('测试\n1.')
    await setCursor(5)
    const beforeSpaceCls = await lineClassesOf()
    check('敲完 1. 尚未敲空格时不提前出列表格式', !beforeSpaceCls[1].includes('cm-md-li'), JSON.stringify(beforeSpaceCls))
    await renderer.send('Input.insertText', { text: ' ' })
    await sleep(160)
    const afterSpaceCls = await lineClassesOf()
    check('普通文字下方敲 1. 空格立刻出列表格式无需打字',
      (await docOf()) === '测试\n1. ' && afterSpaceCls[1].includes('cm-md-li-0') && afterSpaceCls[1].includes('cm-md-li-ordered'),
      `文档=${JSON.stringify(await docOf())} 类=${JSON.stringify(afterSpaceCls)}`)

    // 1b. 普通文字下面敲 `-`：上一行不变 H2、`-` 可见不消失；再敲空格立刻变单个圆点 `•` 且不残留横杆、不出双圆点
    await setDoc('新增付费用户\n')
    await setCursor(7)
    await renderer.send('Input.insertText', { text: '-' })
    await sleep(160)
    const afterDash = JSON.parse(await evaluate(renderer, `(() => {
      const lines = [...document.querySelectorAll('#editor .cm-line')]
      const h1 = lines[0]
      const h2 = lines[1]
      return JSON.stringify({
        line0Class: h1 ? h1.className : '',
        line0FontSize: h1 ? parseFloat(getComputedStyle(h1).fontSize) : 0,
        line0Text: h1 ? h1.textContent : '',
        line1Text: h2 ? h2.textContent : '',
        line1Class: h2 ? h2.className : '',
        bullets: h2 ? h2.querySelectorAll('.cm-md-li-bullet').length : 0,
      })
    })()`))
    check('普通文字下方敲 - 不变 H2 且横杆可见不消失',
      (await docOf()) === '新增付费用户\n-' &&
      !afterDash.line0Class.includes('heading') &&
      afterDash.line0FontSize > 0 && afterDash.line0FontSize < 24 &&
      afterDash.line1Text === '-' &&
      !afterDash.line1Class.includes('cm-md-li') &&
      afterDash.bullets === 0,
      JSON.stringify(afterDash))

    await renderer.send('Input.insertText', { text: ' ' })
    await sleep(160)
    const afterDashSpace = JSON.parse(await evaluate(renderer, `(() => {
      const lines = [...document.querySelectorAll('#editor .cm-line')]
      const line1 = lines[1]
      return JSON.stringify({
        line1Text: line1 ? line1.textContent : '',
        line1Class: line1 ? line1.className : '',
        bullets: line1 ? line1.querySelectorAll('.cm-md-li-bullet').length : 0,
      })
    })()`))
    check('普通文字下方敲 - 空格立刻变单个圆点无横杆',
      (await docOf()) === '新增付费用户\n- ' &&
      afterDashSpace.line1Class.includes('cm-md-li-0') &&
      afterDashSpace.bullets === 1 &&
      !afterDashSpace.line1Text.includes('-'),
      JSON.stringify(afterDashSpace))

    // 1c. 同行敲 `- - ` 只渲染行首 1 个圆点，绝不并排出现两个圆点
    await setDoc('- - 测试')
    await setCursor(6)
    await sleep(160)
    const doubleDashBullets = await evaluate(renderer, `document.querySelector('#editor .cm-line').querySelectorAll('.cm-md-li-bullet').length`)
    check('同行 `- - ` 只画一个圆点不并排出现两个圆点', doubleDashBullets === 1, `圆点数=${doubleDashBullets}`)

    // 2. 删掉 1. 测试 的 1. 后，下面 2. 测试 / 3. 立刻变 1. 测试 / 2. 且 DOM 保持列表格式不丢
    await setDoc('1. 测试\n2. 测试\n3. ')
    await setCursor(3)
    await press(renderer, 'Backspace')
    const afterUnlistCls = await lineClassesOf()
    check('取消第一行列表格式后下面两行归 1./2. 且 DOM 保留列表格式',
      (await docOf()) === '测试\n1. 测试\n2. ' &&
      !afterUnlistCls[0].includes('cm-md-li') &&
      afterUnlistCls[1].includes('cm-md-li-0') &&
      afterUnlistCls[2].includes('cm-md-li-0'),
      `文档=${JSON.stringify(await docOf())} 类=${JSON.stringify(afterUnlistCls)}`)

    // 3. 鼠标直接点在有序列表行左侧 `1.` 上，光标落到正文首字前，打字绝不写出 `X1. 甲`
    await setDoc('1. 甲\n2. 乙')
    await setCursor(8)
    const numMarkPos = JSON.parse(await evaluate(renderer, `(() => {
      const m = document.querySelector('#editor .cm-md-li-ordered .cm-md-listmark')
      if (!m) return 'null'
      const r = m.getBoundingClientRect()
      return JSON.stringify({ x: Math.round(r.left + 2), y: Math.round(r.top + r.height / 2) })
    })()`))
    if (numMarkPos) {
      for (const type of ['mousePressed', 'mouseReleased']) {
        await renderer.send('Input.dispatchMouseEvent', { type, x: numMarkPos.x, y: numMarkPos.y, button: 'left', clickCount: 1 })
      }
      await sleep(160)
    }
    const afterClickHead = await headOf()
    await renderer.send('Input.insertText', { text: 'X' })
    await sleep(160)
    check('鼠标点在 1. 序号上光标自动落正文首字前不伤序号',
      afterClickHead === 3 && (await docOf()) === '1. X甲\n2. 乙',
      `点后光标=${afterClickHead} 打字后=${JSON.stringify(await docOf())}`)

    // 4. 一次 Cmd+Z 撤销：合并/重排一起还原
    await setDoc('1. 测试\n2. 测试\n3. 结尾')
    await setCursor(3)
    await press(renderer, 'Backspace')
    const afterCancel = await docOf()
    await press(renderer, 'KeyZ', 4) // Meta+Z
    const afterUndo = await docOf()
    check('取消首项格式并重排后一次撤销完整还原',
      afterCancel === '测试\n1. 测试\n2. 结尾' && afterUndo === '1. 测试\n2. 测试\n3. 结尾',
      `取消后=${JSON.stringify(afterCancel)} 撤销后=${JSON.stringify(afterUndo)}`)

    // 5. 悬挂缩进真 DOM 坐标测量：长句折行后，第 2 行左边缘位于 `1.` 右侧，靠近正文首字
    const longOrdered = '1. ' + '这是一段专门用于真窗口实测有序列表长句自动折行时悬挂缩进对齐效果的测试文本，确保第二行起点对齐正文首字而不是顶在序号正下方。'.repeat(3)
    await setDoc(longOrdered)
    await setCursor(longOrdered.length)
    await sleep(160)
    const hangGeom = JSON.parse(await evaluate(renderer, `(() => {
      const line = document.querySelector('#editor .cm-md-li-ordered')
      const mark = line && line.querySelector('.cm-md-listmark')
      if (!line || !mark) return 'null'
      const markRect = mark.getBoundingClientRect()
      const range = document.createRange()
      // 找正文第一个字符和足够靠后必在第二行的字符坐标
      const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT)
      let bodyNode = null
      while (walker.nextNode()) {
        if (walker.currentNode.nodeValue && walker.currentNode.nodeValue.includes('这是一段')) {
          bodyNode = walker.currentNode
          break
        }
      }
      if (!bodyNode) return 'null'
      const idx = bodyNode.nodeValue.indexOf('这是一段')
      range.setStart(bodyNode, idx)
      range.setEnd(bodyNode, idx + 1)
      const firstBodyRect = range.getBoundingClientRect()
      // 找第一个 top 明显大于首行的字符（第二行首字）
      let secondLineRect = null
      for (let i = idx + 1; i < bodyNode.nodeValue.length; i++) {
        range.setStart(bodyNode, i)
        range.setEnd(bodyNode, i + 1)
        const r = range.getBoundingClientRect()
        if (r.top > firstBodyRect.top + 8) {
          secondLineRect = r
          break
        }
      }
      return JSON.stringify({
        markLeft: Math.round(markRect.left),
        firstBodyLeft: Math.round(firstBodyRect.left),
        secondLineLeft: secondLineRect ? Math.round(secondLineRect.left) : null,
      })
    })()`))
    check('有序列表长句折行悬挂缩进对齐正文首字而非顶在序号下',
      hangGeom && hangGeom.secondLineLeft !== null &&
      hangGeom.secondLineLeft > hangGeom.markLeft + 8 &&
      Math.abs(hangGeom.secondLineLeft - hangGeom.firstBodyLeft) <= 1,
      JSON.stringify(hangGeom))

    // 6. 退出列表/删空项后停在空行（即便下方隔空行还有另一张列表），光标 X 坐标立刻与普通段落左对齐，打字不跳
    await setDoc('新增付费用户\n\n1. 测试\n2. 测试\n3. \n\n8. 甲')
    await setCursor(22) // 停在 `3. ` 末尾
    await press(renderer, 'Enter') // 退出列表，留空行在 `2. 测试` 下方
    const emptyLineGeom = JSON.parse(await evaluate(renderer, `(() => {
      const v = ${VIEW}
      const paraLeft = v.coordsAtPos(0)?.left ?? null
      const caretPos = v.state.selection.main.head
      const caretLeft = v.coordsAtPos(caretPos)?.left ?? null
      // 段落排版会把分隔空行并进相邻行，不能按行号数 .cm-line。
      const at = v.domAtPos(caretPos).node
      const lineCls = (at.nodeType === 1 ? at : at.parentElement)?.closest('.cm-line')?.className ?? ''
      return JSON.stringify({ paraLeft, caretLeft, lineCls })
    })()`))
    // 后面隔空行还有一项：退出留下的空行补成三行、光标在中间，才是看得见的空段（见 paragraph-layout）。
    check('退出列表后空行不残留列表缩进且光标立刻对齐正文左缘',
      (await docOf()) === '新增付费用户\n\n1. 测试\n2. 测试\n\n\n\n8. 甲' &&
      emptyLineGeom.paraLeft !== null &&
      emptyLineGeom.caretLeft !== null &&
      (!emptyLineGeom.lineCls.includes('cm-md-li') || emptyLineGeom.lineCls.includes('cm-md-li-blank')) &&
      Math.abs(emptyLineGeom.caretLeft - emptyLineGeom.paraLeft) <= 1,
      JSON.stringify(emptyLineGeom))

    for (const [text, first, body] of [
      ['> - 引用里的列表项\n>   续段', '列表项', '续段'],
      ['- 列表项\n  续段', '列表项', '续段'],
      ['> 引用第一行\n> 引用第二行', '第一行', '引用第二行'],
      ['- 列表项\n- [ ] 待办', '列表项', '待办'],
    ]) {
      await setDoc(text)
      const end = at(text, first) + first.length
      const start = at(text, body)
      await setCursor(end)
      await press(renderer, 'ArrowRight')
      const right = await headOf()
      await press(renderer, 'ArrowLeft')
      const left = await headOf()
      await press(renderer, 'ArrowRight')
      await press(renderer, 'ArrowRight')
      await press(renderer, 'Home')
      const home = await headOf()
      const [x, y] = await evaluate(renderer, `(() => {
        const view = ${VIEW}
        const rect = view.coordsAtPos(${start}, 1)
        return [view.contentDOM.getBoundingClientRect().left + 2, (rect.top + rect.bottom) / 2]
      })()`)
      for (const type of ['mousePressed', 'mouseReleased']) {
        await renderer.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
      }
      const click = await headOf()
      check('左右键、Home 和行左点击跨过结构前缀 ' + body,
        right === start && left === end && home === start && click === start,
        JSON.stringify({ text, right, left, home, click, start, end }))
      if (body !== '待办') {
        await press(renderer, 'Backspace')
        check('续行开头一次退格接回上一行 ' + text,
          (await docOf()) === text.slice(0, end) + text.slice(start) && await headOf() === end, await docOf())
      }
    }

    const split = '1. 测试'
    await setDoc(split)
    await setCursor(at(split, '试'))
    for (const key of ['Enter', 'Backspace', 'Backspace']) await press(renderer, key)
    const tabs = []
    for (let n = 0; n < 3; n++) {
      await press(renderer, 'Tab')
      tabs.push(await evaluate(renderer, `(() => {
        const view = ${VIEW}
        return view.coordsAtPos(view.state.selection.main.head, 1).left
      })()`))
    }
    check('拆掉序号后每次 Tab 都继续向右移动',
      (await docOf()) === '1. 测\n       试' && tabs[0] < tabs[1] && tabs[1] < tabs[2],
      JSON.stringify({ tabs, text: await docOf() }))

    await setDoc('> > 内层引用\n> >\n> > 内层第二段\n>\n> 外层末段')
    const quoteLines = await evaluate(renderer, `[...document.querySelectorAll('.cm-line.cm-md-blockquote')]
      .filter(line => line.textContent.trim())
      .map(line => ({
        text: line.textContent.trim(),
        inset: parseFloat(getComputedStyle(line).paddingLeft),
        rails: getComputedStyle(line, '::before').backgroundSize,
      }))`)
    check('内层引用的两段都缩进并显示第二条竖线', quoteLines.length === 3
      && quoteLines[0].inset === quoteLines[1].inset && quoteLines[1].inset > quoteLines[2].inset
      && quoteLines[0].rails.startsWith('20px'), JSON.stringify(quoteLines))

    // 7. 列表项内嵌围栏代码块：在父项后新增同级项时，代码块内编号纹丝不动，外层后续项正常递增
    await setDoc('1. 父项\n    ```\n    8. 代码内A\n    10. 代码内B\n    ```\n2. 下一项')
    await setCursor(5) // `1. 父项` 行尾
    await press(renderer, 'Enter')
    await renderer.send('Input.insertText', { text: '插入项' })
    await sleep(80)
    check('列表内嵌围栏代码块编号不被重排器篡改且外层正常递增',
      (await docOf()) === '1. 父项\n2. 插入项\n    ```\n    8. 代码内A\n    10. 代码内B\n    ```\n3. 下一项',
      JSON.stringify(await docOf()))

    // 8. 双 Tab 缩进孙项按 Shift+Tab 只退一级（从 8 列退到 4 列，不一口吞光两个 Tab）
    await setDoc('1. 父\n\t1. 子\n\t\t1. 孙')
    await setCursor(16) // 停在 `\t\t1. 孙` 正文
    await press(renderer, 'Tab', 8)
    check('双 Tab 缩进孙项按 Shift+Tab 只退一级不吞光缩进',
      (await docOf()) === '1. 父\n\t1. 子\n\t2. 孙',
      JSON.stringify(await docOf()))

    // 9. 多行选区首行是普通段落、次行是列表首项，按 Tab 不把列表首项推成代码块
    await setDoc('说明\n1. 首项\n2. 次项')
    await evaluate(renderer, `${VIEW}.dispatch({ selection: { anchor: 0, head: 10 } })`)
    await sleep(60)
    await press(renderer, 'Tab')
    check('跨段落与列表首项的多行选区按 Tab 不把首项推进代码块',
      (await docOf()) === '说明\n1. 首项\n2. 次项',
      JSON.stringify(await docOf()))

    // 10. 跨行行内代码里的 `2. ` 不被 Paragraph 兜底误渲染成列表缩进（1. 按 CommonMark 本来会打断段落，2. 留在 InlineCode 内）
    await setDoc('`前文\n2. 代码里的编号`')
    await setCursor(0)
    const inlineCodeLineCls = await evaluate(renderer, `(() => {
      const lines = [...document.querySelectorAll('#editor .cm-line')]
      return lines[1]?.className ?? ''
    })()`)
    check('跨行行内代码中的 `2. ` 不误渲染为列表格式',
      !inlineCodeLineCls.includes('cm-md-li'),
      JSON.stringify(inlineCodeLineCls))

    // 11. 双 Tab 空孙项按 Enter / Shift+Tab 退一级不抛 RangeError 且正确留在 1 个 Tab
    await setDoc('1. 甲\n\t1. 乙\n\t\t1. ')
    await setCursor(16)
    await press(renderer, 'Enter')
    check('双 Tab 空孙项按 Enter 退一级不崩溃且只退一个 Tab',
      (await docOf()) === '1. 甲\n\t1. 乙\n\t2. ',
      JSON.stringify(await docOf()))

    // 12. 普通行粘贴围栏代码块时，代码块内乱序编号不被重排器篡改
    await setDoc('说明\n')
    await setCursor(3)
    await evaluate(renderer, `${VIEW}.dispatch({ changes: { from: 3, to: 3, insert: '\`\`\`\\n2. a\\n5. b\\n\`\`\`' }, userEvent: 'input.paste' })`)
    await sleep(80)
    check('粘贴围栏代码块时代码块内编号不被重排器篡改',
      (await docOf()) === '说明\n```\n2. a\n5. b\n```',
      JSON.stringify(await docOf()))

    // 12b. 多行粘贴留在插入点所在的列表、引用和代码块里（走真实的 paste 事件）
    for (const [name, doc, at, to, text, expected] of [
      ['列表里的代码块', '- a\n\n  ```\n  x\n  ```', 14, 14, 'l1\n  l2\nl3', '- a\n\n  ```\n  xl1\n    l2\n  l3\n  ```'],
      ['引用里的代码块', '> ```\n> x\n> ```', 9, 9, 'l1\nl2', '> ```\n> xl1\n> l2\n> ```'],
      ['列表里引用的代码块', '- a\n\n  > ```\n  > x\n  > ```', 18, 18, 'l1\nl2', '- a\n\n  > ```\n  > xl1\n  > l2\n  > ```'],
      ['引用里的多段', '> > a', 5, 5, 'p1\n\np2', '> > ap1\n> >\n> > p2'],
      ['列表项里的多段', '- a\n- b', 3, 3, 'p1\n\np2', '- ap1\n\n  p2\n- b'],
      ['引用里列表项的多段', '> - a', 5, 5, 'p1\n\np2', '> - ap1\n>\n>   p2'],
      ['空列表项接替为同级项', '- a\n- ', 6, 6, '- x\n  - y', '- a\n- x\n  - y'],
      ['列表项末尾粘列表接在后面', '- a\n- b', 3, 3, '- x\n- y', '- a\n- x\n- y\n- b'],
      ['空引用行粘列表', '> a\n> ', 6, 6, '- x\n  - y', '> a\n> - x\n>   - y'],
      ['跨行选区替换保留引用', '> 甲乙\n> 丙丁', 3, 8, 'X\nY', '> 甲X\n> Y丁'],
      ['顶层正文照原样粘贴', '甲', 1, 1, 'x\n\ny', '甲x\n\ny'],
      ['顶层代码块照原样粘贴', '```\nx\n```', 5, 5, 'l1\nl2', '```\nxl1\nl2\n```'],
    ]) {
      await setDoc(doc)
      await setCursor(at, to)
      await evaluate(renderer, `(() => { const d = new DataTransfer(); d.setData('text/plain', ${JSON.stringify(text)}); ${VIEW}.contentDOM.dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true })) })()`)
      await sleep(60)
      const pasted = await docOf()
      await press(renderer, 'KeyZ', 4)
      check('粘贴多行留在原容器：' + name, pasted === expected && await docOf() === doc, JSON.stringify({ pasted, undone: await docOf() }))
    }

    // 12c. 别处复制来的富文本粘贴成 Markdown；没有格式的、代码块里的、ColaMD 自己复制的用纯文本
    for (const [name, doc, at, text, html, expected] of [
      ['GitHub 说明文档', '', 0, 'x',
        '<h2>安装</h2><p>运行 <code>npm i</code> 然后看 <a href="https://a.b/c_(d)">文档</a>。</p><pre lang="bash"><code class="language-bash">npm i\nnpm run dev\n</code></pre><ul><li><input type="checkbox" checked disabled> 完成</li><li><input type="checkbox" disabled> 未完成<ul><li>子项</li></ul></li></ul><blockquote><p>提示</p><ul><li>引用里的项</li></ul></blockquote><table><thead><tr><th>名</th><th>值</th></tr></thead><tbody><tr><td>a|b</td><td><strong>1</strong></td></tr></tbody></table><hr><p><img src="https://a.b/x.png" alt="图"> <img src="data:image/png;base64,AAAA" alt="内嵌"></p>',
        '## 安装\n\n运行 `npm i` 然后看 [文档](<https://a.b/c_(d)>)。\n\n```bash\nnpm i\nnpm run dev\n```\n\n- [x] 完成\n- [ ] 未完成\n  - 子项\n\n> 提示\n>\n> - 引用里的项\n\n| 名 | 值 |\n| --- | --- |\n| a\\|b | **1** |\n\n---\n\n![图](https://a.b/x.png) 内嵌'],
      ['Google 文档的样式粗斜体', '', 0, 'x',
        '<meta charset="utf-8"><b style="font-weight:normal;" id="docs-internal-guid-1"><p dir="ltr"><span style="font-weight:700;">粗体</span><span style="font-weight:400;"> 普通 </span><span style="font-style:italic;">斜体</span><span style="text-decoration:line-through;">删除</span></p><ol><li dir="ltr"><p dir="ltr"><span>第一</span></p></li><li dir="ltr"><p dir="ltr"><span>第二</span></p></li></ol></b>',
        '**粗体** 普通 *斜体*~~删除~~\n\n1. 第一\n2. 第二'],
      ['Word 的列表段落', '', 0, 'x',
        '<html><head><style>p.MsoNormal{}</style></head><body><p class=MsoNormal>正文<o:p></o:p></p><p class=MsoListParagraphCxSpFirst style="mso-list:l0 level1 lfo1"><span style="mso-list:Ignore">·<span>&nbsp;&nbsp;</span></span>甲<o:p></o:p></p><p class=MsoListParagraphCxSpLast style="mso-list:l0 level2 lfo1"><span style="mso-list:Ignore">o<span>&nbsp;</span></span>乙<o:p></o:p></p></body></html>',
        '正文\n\n- 甲\n  - 乙'],
      ['编辑器复制的代码保留空白', '', 0, 'if (a) {\n  b()\n}',
        '<div style="white-space: pre;"><div><span style="color: #c586c0;">if</span> (a) {</div><div>  <span>b</span>()</div><div>}</div></div>',
        'if (a) {\n  b()\n}'],
      ['正文里的 Markdown 字符转义', '', 0, 'x',
        '<p>1. 不是列表 a*b snake_case _强_ $5 &lt;div&gt; # 号 [注]</p><p># 不是标题</p>',
        '1\\. 不是列表 a\\*b snake_case \\_强\\_ \\$5 \\<div> # 号 \\[注\\]\n\n\\# 不是标题'],
      ['换行保留、空白折叠', '', 0, 'x', '<p>第一行<br>第二行\n   多个   空格</p>', '第一行\n第二行 多个 空格'],
      ['粘进引用补引用标记', '> 引用', 4, 'x', '<p><b>甲</b></p><p>乙</p>', '> 引用**甲**\n>\n> 乙'],
      ['粘进列表项补缩进', '- 项', 3, 'x', '<p><b>甲</b></p><p>乙</p>', '- 项**甲**\n\n  乙'],
      ['代码块里用纯文本', '```\nx\n```', 5, 'plain\ntext', '<p><b>粗</b></p>', '```\nxplain\ntext\n```'],
      ['ColaMD 自己复制的用原文', '', 0, '**原文**', '<meta name="generator" content="ColaMD"><p><strong>原文</strong></p>', '**原文**'],
      ['只有 HTML 没有纯文本', '', 0, null, '<p>只有<em>HTML</em></p>', '只有*HTML*'],
    ]) {
      await setDoc(doc)
      await setCursor(at)
      await evaluate(renderer, `(() => { const d = new DataTransfer(); ${text === null ? '' : `d.setData('text/plain', ${JSON.stringify(text)});`} d.setData('text/html', ${JSON.stringify(html)}); ${VIEW}.contentDOM.dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true })) })()`)
      await sleep(60)
      const pasted = await docOf()
      await press(renderer, 'KeyZ', 4)
      check('富文本粘贴：' + name, pasted === expected && await docOf() === doc, JSON.stringify({ pasted, undone: await docOf() }))
    }

    // 12d. 引用、列表里的代码块：退格和 Delete 接行时连同隐藏的容器前缀一起删
    for (const [name, doc, at, keyName, expected] of [
      ['列表代码行首退格接上一行', '- item\n\n  ```py\n  # comment\n  x = 1\n  ```', 30, 'Backspace', '- item\n\n  ```py\n  # commentx = 1\n  ```'],
      ['引用代码行首退格接上一行', '> ```py\n> # comment\n> x = 1\n> ```', 22, 'Backspace', '> ```py\n> # commentx = 1\n> ```'],
      ['二层列表代码行首退格接上一行', '- a\n  - b\n\n    ```\n    l1\n    l2\n    ```', 30, 'Backspace', '- a\n  - b\n\n    ```\n    l1l2\n    ```'],
      ['列表代码空行退格删掉这一行', '- item\n\n  ```py\n  a\n  \n  ```', 22, 'Backspace', '- item\n\n  ```py\n  a\n  ```'],
      ['列表代码行尾 Delete 接下一行', '- item\n\n  ```py\n  # comment\n  x = 1\n  ```', 27, 'Delete', '- item\n\n  ```py\n  # commentx = 1\n  ```'],
      ['引用代码行尾 Delete 接下一行', '> ```py\n> # comment\n> x = 1\n> ```', 19, 'Delete', '> ```py\n> # commentx = 1\n> ```'],
      ['首行代码行首退格不并进开头围栏', '> ```py\n> x = 1\n> ```', 10, 'Backspace', '> ```py\n> x = 1\n> ```'],
      ['末行代码行尾 Delete 不拆收尾围栏', '> ```py\n> x = 1\n> ```', 15, 'Delete', '> ```py\n> x = 1\n> ```'],
    ]) {
      await setDoc(doc)
      await setCursor(at)
      await press(renderer, keyName)
      check('容器代码接行：' + name, (await docOf()) === expected, JSON.stringify(await docOf()))
    }

    // 13. 围栏代码块闭合行之后紧接粘贴/新建有序列表，正常参与重排
    await setDoc('```\ncode\n```')
    await setCursor(12)
    await evaluate(renderer, `${VIEW}.dispatch({ changes: { from: 12, to: 12, insert: '\\n1. 甲\\n5. 乙' }, userEvent: 'input.paste' })`)
    await sleep(80)
    check('围栏代码块闭合后新建有序列表正常重排',
      (await docOf()) === '```\ncode\n```\n1. 甲\n2. 乙',
      JSON.stringify(await docOf()))

    // 14. 选中首项整行替换为普通段落，下方 `2. 乙\n3. 丙` 自动归 `1. / 2.`
    await setDoc('1. 甲\n2. 乙\n3. 丙')
    await evaluate(renderer, `${VIEW}.dispatch({ changes: { from: 0, to: 5, insert: '测试\\n' }, userEvent: 'input.paste' })`)
    await sleep(80)
    check('首项整行被替换为普通文字后下方自动归 1./2.',
      (await docOf()) === '测试\n1. 乙\n2. 丙',
      JSON.stringify(await docOf()))

    // 15. 删掉带子列表的父项首行后，4 空格孤立子项不和下方 0 空格项串组
    await setDoc('1. 父\n    1. 子1\n    2. 子2\n2. 乙')
    await setCursor(3)
    await press(renderer, 'Backspace')
    check('取消带子列表父项格式后孤立子项不和下方顶格项串组且下方归 1.',
      (await docOf()) === '父\n    1. 子1\n    2. 子2\n1. 乙',
      JSON.stringify(await docOf()))

    // 16. 围栏代码块内的 `- [ ] code` 按退格不整段删掉 `[ ] `
    await setDoc('```\n- [ ] code\n```')
    await setCursor(10) // `code` 之前
    await press(renderer, 'Backspace')
    check('围栏代码块内任务文本前退格只删一个空格不拆框',
      (await docOf()) === '```\n- [ ]code\n```',
      JSON.stringify(await docOf()))

    // 17. 普通折行段落里的 `2026. 敬请期待。` 不被误画成列表，且可以正常定位到数字里编辑
    await setDoc('发布会定在\n2026. 敬请期待。')
    await setCursor(0)
    const wrappedYearState = JSON.parse(await evaluate(renderer, `(() => {
      const lines = [...document.querySelectorAll('#editor .cm-line')]
      return JSON.stringify({ cls: lines[1]?.className ?? '' })
    })()`))
    await evaluate(renderer, `${VIEW}.dispatch({ selection: { anchor: 8 }, userEvent: 'select.pointer' })`)
    await sleep(60)
    const yearCaret = await headOf()
    check('普通折行段落里的 2026. 不误变列表也不锁定光标',
      !wrappedYearState.cls.includes('cm-md-li') && yearCaret === 8,
      `cls=${JSON.stringify(wrappedYearState.cls)} caret=${yearCaret}`)

    // 18. 引用后紧跟 Tab（`>\\t1. foo`）不触发重叠装饰崩溃且正常渲染
    await setDoc('>\t1. 引用制表符项')
    await setCursor(4)
    const quoteTabCls = await evaluate(renderer, `[...document.querySelectorAll('#editor .cm-line')][0]?.className ?? ''`)
    check('引用后紧跟 Tab 的有序列表正常渲染无装饰冲突',
      quoteTabCls.includes('cm-md-blockquote') && quoteTabCls.includes('cm-md-li'),
      JSON.stringify(quoteTabCls))

    // 19. 敲 `1.` 后按 Tab 不触发有序列表格式，回车不续 `2.`
    await setDoc('1.')
    await setCursor(2)
    await press(renderer, 'Tab')
    const orderedTabState = JSON.parse(await evaluate(renderer, `(() => {
      const line = document.querySelector('#editor .cm-line')
      return JSON.stringify({
        cls: line?.className ?? '',
        hasMark: !!line?.querySelector('.cm-md-listmark'),
      })
    })()`))
    await press(renderer, 'Enter')
    check('敲 1. 后按 Tab 不触发有序列表格式也不续 2.',
      !orderedTabState.cls.includes('cm-md-li')
        && !orderedTabState.hasMark
        && (await docOf()) === '1.\t\n\n',
      `state=${JSON.stringify(orderedTabState)} doc=${JSON.stringify(await docOf())}`)

    // 20. 敲 `-` 后按 Tab 不触发无序列表格式也不出现圆点，回车不续 `- `
    // 段落排版下「说明」回车是新的一段，所以起点是两段：说明、-
    await setDoc('说明\n\n-')
    await setCursor(5)
    await press(renderer, 'Tab')
    await setCursor(0) // 移开光标验证非激活行也不把 `-` 画成圆点
    const bulletTabState = JSON.parse(await evaluate(renderer, `(() => {
      const lines = [...document.querySelectorAll('#editor .cm-line')]
      const line = lines.find((l) => l.textContent.startsWith('-'))
      return JSON.stringify({
        cls: line?.className ?? '',
        hasBullet: !!line?.querySelector('.cm-md-bullet'),
      })
    })()`))
    await setCursor(6)
    await press(renderer, 'Enter')
    // `-\t` 不是列表，回车按正文新起一段（段落排版：一次回车插入两个换行），不续 `- `。
    check('敲 - 后按 Tab 不触发无序列表格式也不出圆点',
      !bulletTabState.cls.includes('cm-md-li')
        && !bulletTabState.hasBullet
        && (await docOf()) === '说明\n\n-\t\n\n',
      `state=${JSON.stringify(bulletTabState)} doc=${JSON.stringify(await docOf())}`)

    // 21. 引用行 `> 1.` 后按 Tab 插入制表符而非空格，不触发列表格式；回车按引用段落新起一段，不续号
    await setDoc('> 1.')
    await setCursor(4)
    await press(renderer, 'Tab')
    const quoteAfterNumCls = await evaluate(renderer, `[...document.querySelectorAll('#editor .cm-line')][0]?.className ?? ''`)
    await press(renderer, 'Enter')
    check('引用内 1. 后按 Tab 不触发列表格式且回车只续引用',
      (await docOf()) === '> 1.\t\n>\n> ' && !quoteAfterNumCls.includes('cm-md-li'),
      `doc=${JSON.stringify(await docOf())} cls=${JSON.stringify(quoteAfterNumCls)}`)

    // 22. 双击隔空行后有序列表的 `1.` 选中数字，改回 `2` 后同组顺延为 `2. 乙 / 3. 丙`
    await setDoc('1. 甲\n\n插一段\n\n1. 乙\n2. 丙')
    await setCursor(0)
    await sleep(140)
    const secondListMarkPos = JSON.parse(await evaluate(renderer, `(() => {
      const marks = [...document.querySelectorAll('#editor .cm-md-li-ordered .cm-md-listmark')]
      const m = marks[1]
      if (!m) return 'null'
      const r = m.getBoundingClientRect()
      return JSON.stringify({ x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) })
    })()`))
    if (secondListMarkPos) {
      for (const clickCount of [1, 2]) {
        for (const type of ['mousePressed', 'mouseReleased']) {
          await renderer.send('Input.dispatchMouseEvent', {
            type, x: secondListMarkPos.x, y: secondListMarkPos.y, button: 'left', clickCount,
          })
        }
      }
      await sleep(160)
    }
    const dblSel = JSON.parse(await evaluate(renderer, `(() => {
      const r = ${VIEW}.state.selection.main
      return JSON.stringify({ from: r.from, to: r.to, text: ${VIEW}.state.sliceDoc(r.from, r.to) })
    })()`))
    await renderer.send('Input.insertText', { text: '2' })
    await sleep(160)
    check('双击有序序号选中纯数字并改起始号，同组顺延',
      dblSel.text === '1' && (await docOf()) === '1. 甲\n\n插一段\n\n2. 乙\n3. 丙',
      `dblSel=${JSON.stringify(dblSel)} doc=${JSON.stringify(await docOf())}`)

    // 23. 有序列表中间插入普通行：行首 Tab 按上一项正文宽度对齐、接回下方序号，且渲染层不再叠双倍缩进
    const contDoc = '1. 甲\n新内容\n1. 乙\n2. 丙'
    await setDoc(contDoc)
    await setCursor(contDoc.indexOf('新内容'))
    await press(renderer, 'Tab')
    await sleep(140)
    const afterContTab = await docOf()
    const contGeom = JSON.parse(await evaluate(renderer, `(() => {
      const lines = [...document.querySelectorAll('#editor .cm-line')]
      const firstLine = lines[0]
      const contLine = lines[1]
      const findCharLeft = (el, ch) => {
        const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
        while (w.nextNode()) {
          const i = w.currentNode.nodeValue.indexOf(ch)
          if (i >= 0) {
            const r = document.createRange()
            r.setStart(w.currentNode, i)
            r.setEnd(w.currentNode, i + 1)
            return r.getBoundingClientRect().left
          }
        }
        return null
      }
      return JSON.stringify({
        cls: contLine?.className ?? '',
        text: contLine?.textContent ?? '',
        firstLeft: firstLine ? findCharLeft(firstLine, '甲') : null,
        contLeft: contLine ? findCharLeft(contLine, '新') : null,
      })
    })()`))
    check('列表中间插入普通行按 Tab 对齐正文、接回编号且无双倍缩进',
      afterContTab === '1. 甲\n   新内容\n2. 乙\n3. 丙'
        && contGeom.cls.includes('cm-md-li-ordered-cont')
        && contGeom.text === '新内容'
        && contGeom.firstLeft !== null && contGeom.contLeft !== null
        && Math.abs(contGeom.contLeft - contGeom.firstLeft) <= 1,
      `doc=${JSON.stringify(afterContTab)} geom=${JSON.stringify(contGeom)}`)

    // 24. 列表续行按 Shift+Tab 退回顶格，行首退格接回上一行
    await press(renderer, 'Tab', 8) // Shift+Tab
    const afterContShiftTab = await docOf()
    await press(renderer, 'Tab')
    await press(renderer, 'Backspace')
    const afterContBackspace = await docOf()
    check('列表续行按 Shift+Tab 退回顶格，行首退格一次接回',
      afterContShiftTab === '1. 甲\n新内容\n1. 乙\n2. 丙'
        && afterContBackspace === '1. 甲新内容\n2. 乙\n3. 丙',
      `shiftTab=${JSON.stringify(afterContShiftTab)} backspace=${JSON.stringify(afterContBackspace)}`)

    // 25. 嵌套子列表中间插普通行：紧挨着子项的行不论缩进几格都接在子项的段落里（懒续行），
    // Tab 一次对齐子项正文并接回编号，再按继续缩进。Shift+Tab 逐级退回。
    const nestedContDoc = '1. 甲\n    1. 子一\n新内容\n    1. 子二\n1. 乙'
    await setDoc(nestedContDoc)
    await setCursor(nestedContDoc.indexOf('新内容'))
    await press(renderer, 'Tab')
    const nestedTab1 = await docOf()
    await press(renderer, 'Tab')
    const nestedTab2 = await docOf()
    await press(renderer, 'Tab', 8)
    const nestedShift1 = await docOf()
    await press(renderer, 'Tab', 8)
    const nestedShift2 = await docOf()
    check('嵌套列表中间普通行 Tab/Shift+Tab 逐级对齐并恢复编号',
      nestedTab1 === '1. 甲\n    1. 子一\n       新内容\n    2. 子二\n2. 乙'
        && nestedTab2 === '1. 甲\n    1. 子一\n         新内容\n    2. 子二\n2. 乙'
        && nestedShift1 === nestedTab1
        && nestedShift2 === nestedContDoc,
      JSON.stringify({ nestedTab1, nestedTab2, nestedShift1, nestedShift2 }))

    // 26. 一级有序与无序列表都和普通正文最左侧齐平，二级起才缩进，折行第二行与首行正文严格对齐
    const alignDoc = [
      '普通正文段落',
      '',
      '1. ' + '一级有序列表长句测试用于验证顶格对齐以及折行后第二行与首行正文严丝合缝。'.repeat(2),
      '   1. ' + '二级有序列表长句测试用于验证二级缩进以及折行后第二行与首行正文严丝合缝。'.repeat(2),
      '   2. 二级第二条',
      '',
      '- ' + '一级无序列表长句测试用于验证顶格对齐以及折行后第二行与首行正文严丝合缝。'.repeat(2),
      '  - ' + '二级无序列表长句测试用于验证二级缩进以及折行后第二行与首行正文严丝合缝。'.repeat(2),
    ].join('\n')
    await setDoc(alignDoc)
    await setCursor(0)
    await sleep(160)
    const alignGeom = JSON.parse(await evaluate(renderer, `(() => {
      const charRect = (el, ch) => {
        const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
        while (w.nextNode()) {
          const i = w.currentNode.nodeValue.indexOf(ch)
          if (i >= 0) {
            const r = document.createRange()
            r.setStart(w.currentNode, i)
            r.setEnd(w.currentNode, i + 1)
            return r.getBoundingClientRect()
          }
        }
        return null
      }
      const wrapRect = (el, firstTop) => {
        const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
        while (w.nextNode()) {
          const t = w.currentNode.nodeValue
          for (let i = 0; i < t.length; i++) {
            const r = document.createRange()
            r.setStart(w.currentNode, i)
            r.setEnd(w.currentNode, i + 1)
            const rect = r.getBoundingClientRect()
            if (rect.width > 0 && rect.top > firstTop + 8) return rect
          }
        }
        return null
      }
      const lines = [...document.querySelectorAll('#editor .cm-line')]
      const find = s => lines.find(l => l.textContent.includes(s))
      const pL = charRect(find('普通正文段落'), '普').left
      const o1 = find('一级有序列表长句')
      const o2 = find('二级有序列表长句')
      const u1 = find('一级无序列表长句')
      const u2 = find('二级无序列表长句')
      const o1Body = charRect(o1, '一')
      const o2Body = charRect(o2, '二')
      const u1Body = charRect(u1, '一')
      const u2Body = charRect(u2, '二')
      return JSON.stringify({
        o1Flush: Math.abs(o1.querySelector('.cm-md-listmark').getBoundingClientRect().left - pL),
        o1Hang: Math.abs(wrapRect(o1, o1Body.top).left - o1Body.left),
        o2Indent: o2.querySelector('.cm-md-listmark').getBoundingClientRect().left - pL,
        o2Hang: Math.abs(wrapRect(o2, o2Body.top).left - o2Body.left),
        u1Flush: Math.abs(u1.querySelector('.cm-md-li-bullet').getBoundingClientRect().left - pL),
        u1Hang: Math.abs(wrapRect(u1, u1Body.top).left - u1Body.left),
        u2Indent: u2.querySelector('.cm-md-li-bullet').getBoundingClientRect().left - pL,
        u2Hang: Math.abs(wrapRect(u2, u2Body.top).left - u2Body.left),
      })
    })()`))
    check('一级有序与无序列表顶格对齐正文、二级起缩进，且折行第二行 0px 对齐',
      alignGeom.o1Flush <= 1 && alignGeom.o1Hang <= 1 && alignGeom.o2Indent >= 16 && alignGeom.o2Hang <= 1
        && alignGeom.u1Flush <= 1 && alignGeom.u1Hang <= 1 && alignGeom.u2Indent >= 16 && alignGeom.u2Hang <= 1,
      JSON.stringify(alignGeom))

    // 27. 三击选中一行不吞行尾换行符，也不在下一行左侧空白区域画出选区色带；跨行停在下一行行首同样不出血
    const triPt = JSON.parse(await evaluate(renderer, `(() => {
      const o2 = [...document.querySelectorAll('#editor .cm-line')].find(l => l.textContent.includes('二级有序列表长句'))
      const r = o2.getBoundingClientRect()
      return JSON.stringify({ x: Math.round(r.left + 80), y: Math.round(r.top + 12) })
    })()`))
    for (const clickCount of [1, 2, 3]) {
      await renderer.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: triPt.x, y: triPt.y, button: 'left', clickCount })
      await renderer.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: triPt.x, y: triPt.y, button: 'left', clickCount })
    }
    await sleep(160)
    const triSel = JSON.parse(await evaluate(renderer, `(() => {
      const view = ${VIEW}
      const sel = view.state.selection.main
      const line = view.state.doc.lineAt(sel.from)
      const o2 = [...document.querySelectorAll('#editor .cm-line')].find(l => l.textContent.includes('二级有序列表长句'))
      const next = [...document.querySelectorAll('#editor .cm-line')].find(l => l.textContent.includes('二级第二条'))
      const o2Rect = o2.getBoundingClientRect()
      const nextRect = next.getBoundingClientRect()
      const padLeft = parseFloat(getComputedStyle(o2).paddingLeft)
      const rects = [...document.querySelectorAll('#editor .cm-selectionLayer .cm-selectionBackground')].map(el => el.getBoundingClientRect())
      return JSON.stringify({
        exactLine: sel.from === line.from && sel.to === line.to,
        rectCount: rects.length,
        bleedsNext: rects.some(r => r.bottom > nextRect.top + 2),
        wrapAligned: rects.length >= 2 && Math.abs(rects[1].left - (o2Rect.left + padLeft)) <= 1,
      })
    })()`))
    check('三击缩进列表项只选当前行，折行选区贴齐正文且不出血到下一行空白',
      triSel.exactLine && triSel.rectCount === 2 && !triSel.bleedsNext && triSel.wrapAligned,
      JSON.stringify(triSel))

    // 即便选区包含换行符（如 Shift+下箭头落到下一行行首），下一行左侧空白也不画色带
    const crossSel = JSON.parse(await evaluate(renderer, `(() => {
      const view = ${VIEW}
      const doc = view.state.doc
      let cur
      for (let i = 1; i <= doc.lines; i++) if (doc.line(i).text.includes('二级有序列表长句')) { cur = doc.line(i); break }
      const nxt = doc.line(cur.number + 1)
      view.dispatch({ selection: { anchor: cur.from, head: nxt.from } })
      return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
        const nextEl = [...document.querySelectorAll('#editor .cm-line')].find(l => l.textContent.includes('二级第二条'))
        const nextRect = nextEl.getBoundingClientRect()
        const rects = [...document.querySelectorAll('#editor .cm-selectionLayer .cm-selectionBackground')].map(el => el.getBoundingClientRect())
        resolve(JSON.stringify({
          rectCount: rects.length,
          bleedsNext: rects.some(r => r.bottom > nextRect.top + 2),
        }))
      })))
    })()`))
    check('选区终点停在下一行行首时不在下一行左侧空白区域画色带',
      crossSel.rectCount === 2 && !crossSel.bleedsNext,
      JSON.stringify(crossSel))

    for (const text of ['> 甲\n>\n> 乙', '- 甲\n\n  乙']) {
      await setDoc(text)
      await setCursor(text.indexOf('甲'), text.length)
      const bands = await evaluate(renderer, `new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
        const v = ${VIEW}
        const rects = [...document.querySelectorAll('#editor .cm-selectionLayer .cm-selectionBackground')].map(el => el.getBoundingClientRect())
        const glyphs = [v.coordsAtPos(v.state.selection.main.from), v.coordsAtPos(v.state.doc.length - 1)]
        resolve(rects.length === 2 && glyphs.every((g, i) => g && Math.abs(rects[i].left - g.left) <= 1 &&
          rects[i].top <= g.top + 1 && rects[i].bottom >= g.bottom - 1))
      })))`)
      check('跨' + (text.startsWith('>') ? '引用' : '列表续段') + '分隔只绘制两行正文选区', bands, JSON.stringify(text))
    }

    // 引用的边框在 padding 外，折行选区必须从正文列画起。
    for (const prefix of ['- 外\n\n  > ', '> - ']) {
      const text = prefix + '折行选区'.repeat(32)
      await setDoc(text)
      await setCursor(prefix.length, text.length)
      const offsets = await evaluate(renderer, `new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
        const v = ${VIEW}
        const left = v.coordsAtPos(${prefix.length}, 1).left
        resolve([...v.dom.querySelectorAll('.cm-selectionLayer .cm-selectionBackground')].map(el => el.getBoundingClientRect().left - left))
      })))`)
      check('引用与列表交错时折行选区紧贴正文 ' + JSON.stringify(prefix),
        offsets.length >= 2 && offsets.every(x => Math.abs(x) <= 1), JSON.stringify(offsets))
    }

    // 28. 列表第一行正文、长句折行、项内续行从同一个位置开始：圆点、序号、两位序号、待办、嵌套、引用里。
    const long = '长'.repeat(120)
    const continuationDoc = [`- 圆${long}`, '  圆续', '', '甲', '', `1. 序${long}`, '   序续', '', '乙', '',
      `9. 九${long}`, '   九续', `10. 十${long}`, '    十续', '', '丙', '', `- [ ] 待${long}`, '  待续', '', '丁', '',
      '1. 外', `   - 内${long}`, '     内续', '', '戊', '', `> - 引${long}`, '>   引续'].join('\n')
    await setDoc(continuationDoc)
    await setCursor(continuationDoc.indexOf('甲'))
    await sleep(200)
    const align = JSON.parse(await evaluate(renderer, `(() => {
      const v = ${VIEW}
      const left = (pos) => Math.round(v.coordsAtPos(pos, 1).left)
      const doc = v.state.doc.toString()
      const wrap = (from) => { const top = v.coordsAtPos(from, 1).top; for (let p = from + 1; p < from + 200; p++) { const c = v.coordsAtPos(p, 1); if (c.top > top + 5) return Math.round(c.left) } return null }
      // 每组：第一行首字、它折到第二行的首字、续行首字（以及同一列表另一项的首字）。
      const group = (first, cont, more = []) => {
        const at = doc.indexOf(first)
        return [left(at), wrap(at), left(doc.indexOf(cont)), ...more.map(t => left(doc.indexOf(t)))]
      }
      return JSON.stringify({
        bullet: group('圆长', '圆续'), ordered: group('序长', '序续'), nine: group('九长', '九续'), wide: group('十长', '十续'),
        task: group('待长', '待续'), nested: group('内长', '内续'), quoted: group('引长', '引续'),
      })
    })()`))
    for (const [name, xs] of Object.entries(align)) {
      check(`列表首行正文、折行、续行对齐：${name}`, xs.every(x => x !== null && Math.abs(x - xs[0]) <= 1), JSON.stringify(xs))
    }

    const guardedQuote = '> > 引用'
    await setDoc(guardedQuote)
    await setCursor(at(guardedQuote, '引用'))
    const beforeQuoteTab = await caretCoords()
    await press(renderer, 'Tab')
    const afterQuoteTab = await caretCoords()
    const quoteState = await evaluate(renderer, `(() => {
      const line = document.querySelector('#editor .cm-line')
      return [line?.className, line?.dataset.quotePath, line?.textContent]
    })()`)
    check('引用首字前 Tab 的保护字符不可见，光标右移且保留两层引用',
      !!beforeQuoteTab && !!afterQuoteTab && afterQuoteTab.left > beforeQuoteTab.left &&
      afterQuoteTab.top === beforeQuoteTab.top && !quoteState[0].includes('cm-md-codeblock') &&
      JSON.parse(quoteState[1] ?? '[]').length === 2 && !quoteState[2].includes('\u200b'),
      JSON.stringify({ beforeQuoteTab, afterQuoteTab, quoteState }))

    const sourceDoc = 'first\nsecond\nthird'
    await setDoc(sourceDoc)
    await setCursor(at(sourceDoc, 'second') + 3)
    await evaluate(renderer, "document.getElementById('source-toggle-btn').click()")
    const source = "document.getElementById('source-editor')"
    const sourceState = () => evaluate(renderer, `(() => {
      const s = ${source}
      return { value: s.value, start: s.selectionStart, end: s.selectionEnd,
        direction: s.selectionDirection, focused: document.activeElement === s }
    })()`)
    await press(renderer, 'Tab')
    const inserted = await sourceState()
    check('源码单光标 Tab 写入真实制表符并保留焦点',
      inserted.value === 'first\nsec\tond\nthird' && inserted.start === 10 && inserted.end === 10 && inserted.focused,
      JSON.stringify(inserted))
    // 离屏的 CDP 按键不会调用系统编辑菜单。直接读取浏览器原生撤销栈。
    const didUndo = await evaluate(renderer, "document.execCommand('undo')")
    const undone = await sourceState()
    check('源码 Tab 进入文本框原生撤销栈', didUndo && undone.value === sourceDoc, JSON.stringify(undone))

    await evaluate(renderer, `${source}.setSelectionRange(0, ${at(sourceDoc, 'third')}, 'backward')`)
    await press(renderer, 'Tab')
    const indented = await sourceState()
    check('源码多选 Tab 缩进所选行并保留反向选区',
      indented.value === '  first\n  second\nthird' && indented.start === 2 &&
      indented.end === at(indented.value, 'third') && indented.direction === 'backward' && indented.focused,
      JSON.stringify(indented))
    await press(renderer, 'Tab', 8)
    const outdented = await sourceState()
    check('源码 Shift+Tab 整批退缩进并保留反向选区',
      outdented.value === sourceDoc && outdented.start === 0 && outdented.end === at(sourceDoc, 'third') &&
      outdented.direction === 'backward', JSON.stringify(outdented))
    await evaluate(renderer, `${source}.setSelectionRange(0, 0)`)
    await press(renderer, 'Tab')
    await press(renderer, 'Tab', 8)
    const leadingTab = await sourceState()
    check('源码行首单个 Tab 可用一次 Shift+Tab 完整退回',
      leadingTab.value === sourceDoc && leadingTab.start === 0 && leadingTab.end === 0 && leadingTab.focused,
      JSON.stringify(leadingTab))
    await press(renderer, 'Escape')
    await press(renderer, 'Tab')
    const afterEscape = await sourceState()
    check('按过 Escape 后 Tab 仍然编辑源码', afterEscape.value === '\t' + sourceDoc && afterEscape.focused, JSON.stringify(afterEscape))
    const sourceTab = await evaluate(renderer, "document.querySelector('.tab-entry.active').dataset.tabId")
    const activeTabId = () => evaluate(renderer, "document.querySelector('.tab-entry.active').dataset.tabId")
    await evaluate(renderer, "document.querySelector('.tab-new-btn').click()")
    for (let n = 0; n < 60 && await activeTabId() === sourceTab; n++) await sleep(50)
    const switchedAway = await activeTabId() !== sourceTab
    await evaluate(renderer, `document.querySelector('[data-tab-id="'+${JSON.stringify(sourceTab)}+'"]').click()`)
    for (let n = 0; n < 60 && await activeTabId() !== sourceTab; n++) await sleep(50)
    const restored = await sourceState()
    check('切回源码标签时焦点恢复到文本框', switchedAway && restored.value === afterEscape.value && restored.focused, JSON.stringify(restored))
    await evaluate(renderer, `${source}.setSelectionRange(0, 0)`)
    await press(renderer, 'Tab')
    const afterRestore = await sourceState()
    check('切回源码标签后的第一个 Tab 写入原文', afterRestore.value === '\t\t' + sourceDoc && afterRestore.focused, JSON.stringify(afterRestore))

    reportChecks()
  } finally {
    stopVerifyApp(udd)
    try { process.kill(-child.pid) } catch { /* 已经退了 */ }
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 2
})
