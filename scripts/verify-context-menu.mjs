// 正文右键菜单的真机回归（#163）：真实的右键事件 → 渲染进程组菜单 → 主进程建原生菜单。
// 主进程里把 Menu.popup 换成记录，菜单不真的弹出；点菜单项走 MenuItem.click，和用户点的是同一条路。
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { assertBuildFresh } from './build-freshness.mjs'
import { stopVerifyApp, verifyWorkdir } from './verify-workdir.mjs'

assertBuildFresh()
const ROOT = fileURLToPath(new URL('..', import.meta.url))
const electron = createRequire(import.meta.url)('electron')
const { dir, udd } = verifyWorkdir('context-menu')
const file = join(dir, 'menu.md')
writeFileSync(join(dir, 'picture.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="80"><rect width="160" height="80" fill="#8ab"/></svg>')
writeFileSync(join(dir, 'picture copy.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="80"><rect width="160" height="80" fill="#8ab"/></svg>')
const fixture = [
  '# 标题',
  '',
  '第一段文字，有 **粗体** 和 [链接](https://example.com/a) 在中间。',
  '',
  '| 姓名 | 数量 | 备注 |',
  '| :--- | :---: | ---: |',
  '| 苹果 | 3 | 红色 |',
  '| 香蕉 | 5 | 黄色 |',
  '',
  '```js',
  'const a = 1',
  '```',
  '',
  '$$',
  'E = mc^2',
  '$$',
  '',
  '![图](picture.svg)',
  '',
  '最后一段在这里。',
  '',
].join('\n')
writeFileSync(file, fixture)
const port = 9960 + Math.floor(Math.random() * 10)
const inspect = port + 1000
const isolatedHome = join(dir, 'home')
mkdirSync(isolatedHome, { recursive: true })
const launcher = join(dir, 'launch.cjs')
writeFileSync(launcher, `const {app}=require('electron');app.setPath('home',${JSON.stringify(isolatedHome)});require(${JSON.stringify(join(ROOT, 'scripts/offscreen-window.cjs'))})`)
const child = spawn(electron, [launcher, file, `--user-data-dir=${udd}`, `--remote-debugging-port=${port}`, `--inspect=${inspect}`], { cwd: ROOT, stdio: 'ignore' })
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
let ws, mainWS, restoreClipboard, passed = 0, failed = 0
const errors = []
const check = (name, ok, detail = '') => {
  if (ok) { passed++; console.log(`PASS ${name}`) }
  else { failed++; console.error(`FAIL ${name}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`) }
}

try {
  let page
  for (let i = 0; i < 150 && !page; i++) {
    try { page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(target => target.type === 'page') } catch {}
    if (!page) await sleep(100)
  }
  assert(page, '测试窗口未启动')
  ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', reject) })
  let id = 0
  const pending = new Map()
  ws.addEventListener('message', event => {
    const message = JSON.parse(event.data)
    if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails)
    if (!message.id) return
    const request = pending.get(message.id)
    pending.delete(message.id)
    message.error ? request.reject(new Error(JSON.stringify(message.error))) : request.resolve(message.result)
  })
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    pending.set(++id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
  })
  const evaluate = async expression => {
    const response = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    assert(!response.exceptionDetails, JSON.stringify(response.exceptionDetails))
    return response.result.value
  }
  let mainTarget
  for (let i = 0; i < 100 && !mainTarget; i++) {
    try { mainTarget = (await (await fetch(`http://127.0.0.1:${inspect}/json/list`)).json()).find(target => target.type === 'node') } catch {}
    if (!mainTarget) await sleep(100)
  }
  assert(mainTarget, '主进程调试连接未启动')
  mainWS = new WebSocket(mainTarget.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => { mainWS.addEventListener('open', resolve); mainWS.addEventListener('error', reject) })
  const mainEval = async expression => {
    const requestId = ++id
    const reply = new Promise(resolve => {
      const receive = event => {
        const message = JSON.parse(event.data)
        if (message.id !== requestId) return
        mainWS.removeEventListener('message', receive)
        resolve(message)
      }
      mainWS.addEventListener('message', receive)
    })
    mainWS.send(JSON.stringify({ id: requestId, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }))
    const response = await reply
    assert(!response.error && !response.result.exceptionDetails, JSON.stringify(response))
    return response.result.result?.value
  }
  const ELECTRON = "process.getBuiltinModule('module').createRequire(process.cwd() + '/package.json')('electron')"
  // 弹菜单改成记录：保留 MenuItem 对象，好按文案找到它再点
  await mainEval(`(() => {
    const { Menu, clipboard } = ${ELECTRON}
    globalThis.__menuClipboard = clipboard; globalThis.ClipboardItem = ${ELECTRON}.ClipboardItem ?? globalThis.ClipboardItem
    Menu.prototype.popup = function (options) { globalThis.__lastMenu = this; globalThis.__lastMenuOptions = options ?? null }
  })()`)
  // 这一版 Electron 的剪贴板是异步接口（见 verify-copy-markdown.cjs）。跑完把用户的剪贴板放回去。
  await mainEval(`(async () => {
    globalThis.__savedClipboard = await Promise.all((await __menuClipboard.read()).filter(item => item.types.length).map(async item => new ClipboardItem(
      Object.fromEntries(await Promise.all(item.types.map(async type => [type, await item.getType(type)]))))))
  })()`)

  restoreClipboard = () => mainEval(`(async () => { __menuClipboard.clear(); if (globalThis.__savedClipboard?.length) await __menuClipboard.write(globalThis.__savedClipboard) })()`)
  await send('Runtime.enable')
  await send('Emulation.setFocusEmulationEnabled', { enabled: true })
  for (let i = 0; i < 100; i++) {
    if (await evaluate(`!!document.querySelector('.cm-md-table-header')`)) break
    await sleep(100)
  }
  await evaluate(`window.v = document.querySelector('#editor .cm-content').cmTile.root.view; v.focus(); 1`)
  const doc = () => evaluate('v.state.doc.toString()')
  const setDoc = async text => {
    await evaluate(`v.dispatch({changes:{from:0,to:v.state.doc.length,insert:${JSON.stringify(text)}},selection:{anchor:0}}); v.focus(); 1`)
    await sleep(200)
  }
  const select = (text, offset = 0, length = 0) => evaluate(`(() => {
    const anchor = v.state.doc.toString().indexOf(${JSON.stringify(text)}) + ${offset}
    v.dispatch({selection:{anchor,head:anchor+${length}}}); v.focus(); return anchor
  })()`)
  const selection = () => evaluate('({ anchor: v.state.selection.main.anchor, head: v.state.selection.main.head })')

  // 菜单的可读快照：[{label, enabled, checked, type, submenu}]
  const readMenu = () => mainEval(`(() => {
    const dump = menu => menu.items.map(item => ({ label: item.label, type: item.type, enabled: item.enabled, checked: item.checked, accelerator: item.accelerator ?? null, submenu: item.submenu ? dump(item.submenu) : null }))
    return globalThis.__lastMenu ? dump(globalThis.__lastMenu) : null
  })()`)
  const clickMenu = path => mainEval(`(() => {
    let menu = globalThis.__lastMenu, item
    for (const label of ${JSON.stringify(path)}) {
      item = menu.items.find(entry => entry.label === label)
      if (!item) throw new Error('菜单里没有 ' + label + '：' + menu.items.map(entry => entry.label).join('、'))
      menu = item.submenu
    }
    const { BrowserWindow } = ${ELECTRON}
    const win = BrowserWindow.getAllWindows()[0]
    item.click(undefined, win, win.webContents)
    return true
  })()`)
  const pointOf = expression => evaluate(`(() => { const r = (${expression}); return r ? { x: Math.round(r.x), y: Math.round(r.y) } : null })()`)
  // 先把目标滚进视口：点在窗口外面的右键根本到不了编辑器
  const textPoint = async (text, offset = 1) => {
    await evaluate(`(() => {
      const at = v.state.doc.toString().indexOf(${JSON.stringify(text)}) + ${offset}
      const { node } = v.domAtPos(at); (node.nodeType === 1 ? node : node.parentElement).scrollIntoView({ block: 'center' }); v.requestMeasure(); return 1
    })()`)
    await sleep(80)
    return pointOf(`(() => {
      const at = v.state.doc.toString().indexOf(${JSON.stringify(text)}) + ${offset}
      const c = v.coordsAtPos(at); if (!c || c.bottom < 0 || c.top > innerHeight) return null
      return { x: c.left + 1, y: (c.top + c.bottom) / 2 }
    })()`)
  }
  const elementPoint = selector => pointOf(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null
    el.scrollIntoView({ block: 'center' }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
  })()`)
  const rightClick = async point => {
    assert(point, '找不到右键位置')
    await mainEval('globalThis.__lastMenu = null')
    for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, ...point, button: 'right', buttons: type === 'mousePressed' ? 2 : 0, clickCount: 1 })
    for (let i = 0; i < 40; i++) {
      const menu = await readMenu()
      if (menu) return menu
      await sleep(25)
    }
    return null
  }
  const labels = menu => (menu ?? []).map(item => item.type === 'separator' ? '—' : item.label)
  const find = (menu, label) => (menu ?? []).find(item => item.label === label)
  const zh = await evaluate(`document.documentElement.lang.startsWith('zh') || navigator.language.startsWith('zh')`)
  const L = (cn, en) => (zh ? cn : en)
  const clipboard = () => mainEval(`(async () => {
    const items = await __menuClipboard.read()
    const html = items[0]?.types.includes('text/html') ? await (await items[0].getType('text/html')).text() : ''
    return { text: await __menuClipboard.readText(), html }
  })()`)

  // 1. 正文，没有选区
  await setDoc(fixture)
  let menu = await rightClick(await textPoint('第一段', 1))
  const topLabels = labels(menu)
  check('正文右键：剪贴板一组在上，转换为、插入在下', JSON.stringify(topLabels) === JSON.stringify([L('剪切', 'Cut'), L('复制', 'Copy'), L('粘贴', 'Paste'), L('粘贴为纯文本', 'Paste as Plain Text'), '—', L('转换为', 'Turn Into'), L('插入', 'Insert')]), topLabels)
  check('没有选区时剪切、复制置灰', find(menu, L('剪切', 'Cut'))?.enabled === false && find(menu, L('复制', 'Copy'))?.enabled === false)
  const sel1 = await selection()
  check('右键不自动选词，只放光标', sel1.anchor === sel1.head, sel1)
  const convert = find(menu, L('转换为', 'Turn Into'))?.submenu
  check('转换为里给当前块类型打勾', find(convert, L('正文', 'Text'))?.checked === true && find(convert, L('标题 1', 'Heading 1'))?.checked === false)
  check('标题项显示 ⌘1 到 ⌘6', find(convert, L('标题 2', 'Heading 2'))?.accelerator === 'CmdOrCtrl+2')

  // 2. 转换为标题 2
  await clickMenu([L('转换为', 'Turn Into'), L('标题 2', 'Heading 2')])
  await sleep(100)
  check('转换为标题 2', (await doc()).includes('\n## 第一段文字'), (await doc()).slice(0, 60))

  // 3. 有选区：右键落在选区里保留选区，并出现格式项
  await setDoc(fixture)
  const start = await select('粗体', 0, 2)
  menu = await rightClick(await textPoint('粗体', 1))
  const sel2 = await selection()
  check('右键落在选区里保留选区', sel2.anchor === start && sel2.head === start + 2, sel2)
  check('有选区时出现格式项，已有的格式打勾', find(menu, L('加粗', 'Bold'))?.checked === true && find(menu, L('斜体', 'Italic'))?.checked === false, labels(menu))
  // 右键落在选区外：选区收成点击处的光标
  await select('第一段', 0, 3)
  await rightClick(await textPoint('最后一段', 2))
  const sel3 = await selection()
  const lastAt = (await doc()).indexOf('最后一段')
  check('右键落在选区外，光标移到点击处、不选词', sel3.anchor === sel3.head && Math.abs(sel3.head - lastAt) <= 3, { sel3, lastAt })

  // 全选跨过围栏，从正文右键，转换子菜单仍可打开查看。
  const mixedCode = 'aaa 段落\n\n```js\nlet x\n```'
  await setDoc(mixedCode)
  await select('aaa 段落', 0, mixedCode.length)
  menu = await rightClick(await textPoint('aaa 段落', 2))
  const mixedConvert = find(menu, L('转换为', 'Turn Into'))
  const targets = mixedConvert?.submenu?.filter(item => item.type !== 'separator')
  check('全选正文与代码块右键：转换子菜单仍显示，转换项全部置灰且无勾选',
    mixedConvert?.enabled === true && targets?.length === 12 && targets.every(item => !item.enabled && !item.checked), menu)

  // 4. 链接
  await setDoc(fixture)
  menu = await rightClick(await textPoint('链接', 1))
  check('链接右键给出打开、复制地址、编辑、取消链接', ['打开链接', '复制链接地址', '编辑链接', '取消链接'].every((cn, i) => find(menu, L(cn, ['Open Link', 'Copy Link Address', 'Edit Link', 'Remove Link'][i]))), labels(menu))
  await clickMenu([L('复制链接地址', 'Copy Link Address')])
  await sleep(150)
  check('复制链接地址', (await clipboard()).text === 'https://example.com/a', await clipboard())
  menu = await rightClick(await textPoint('链接', 1))
  await clickMenu([L('取消链接', 'Remove Link')])
  await sleep(100)
  check('取消链接保留文字', (await doc()).includes('和 链接 在中间') && !(await doc()).includes('](https://example.com/a)'), (await doc()).split('\n')[2])
  // 富文本里网址是藏着的：「编辑链接」临时露出这一条的源码并选中网址，直接输入就替换网址
  await setDoc(fixture)
  menu = await rightClick(await textPoint('链接', 1))
  await clickMenu([L('编辑链接', 'Edit Link')])
  await sleep(150)
  check('编辑链接露出这一条的网址', await evaluate(`document.querySelector('.cm-content').textContent.includes('](https://example.com/a)')`))
  await send('Input.insertText', { text: 'https://new.test' })
  await sleep(100)
  check('编辑链接后输入替换网址', (await doc()).includes('[链接](https://new.test)'), (await doc()).split('\n')[2])
  await select('最后一段', 0)
  await sleep(100)
  check('光标离开后链接收回', !(await evaluate(`document.querySelector('.cm-content').textContent.includes('](https://new.test)')`)))

  // 5. 表格
  await setDoc(fixture)
  const cell = n => `document.querySelectorAll('.cm-md-table-row')[${n[0]}].querySelectorAll('.cm-md-table-cell')[${n[1]}]`
  menu = await rightClick(await pointOf(`(() => { const r = ${cell([1, 1])}.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`))
  check('表格右键：没有转换为，只有插入', !find(menu, L('转换为', 'Turn Into')) && !!find(menu, L('插入', 'Insert')), labels(menu))
  check('表格右键：插入行列、对齐、移动、复制表格、删除', ['在上方插入行', '在下方插入行', '在左侧插入列', '在右侧插入列', '对齐', '移动', '复制表格', '删除行', '删除列', '删除表格'].every(cn => find(menu, L(cn, cn)) || !zh), labels(menu))
  const align = find(menu, L('对齐', 'Align'))?.submenu
  check('对齐里给当前列的对齐打勾（居中）', find(align, L('居中', 'Center'))?.checked === true && find(align, L('左对齐', 'Left'))?.checked === false, align)
  await clickMenu([L('在左侧插入列', 'Insert Column Left')])
  await sleep(100)
  const delimiter = (await doc()).split('\n').find(line => /^\|\s*:?-/.test(line))
  check('左侧插入列后各列对齐不乱', /^\|\s*:-+\s*\|\s*-+\s*\|\s*:-+:\s*\|\s*-+:\s*\|$/.test(delimiter), delimiter)
  // 表头行
  await setDoc(fixture)
  menu = await rightClick(await pointOf(`(() => { const r = ${cell([0, 0])}.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`))
  check('表头行：在上方插入行、删除行置灰', find(menu, L('在上方插入行', 'Insert Row Above'))?.enabled === false && find(menu, L('删除行', 'Delete Row'))?.enabled === false, labels(menu))
  await clickMenu([L('复制表格', 'Copy Table')])
  await sleep(200)
  const copied = await clipboard()
  check('复制表格：剪贴板里有 Markdown 原文和 HTML 表格', copied.text.includes('| 姓名 | 数量 | 备注 |') && copied.text.includes('| 香蕉 | 5 | 黄色 |') && /<table/i.test(copied.html), copied)
  check('复制表格后选区放回原处', (await selection()).anchor === (await selection()).head)

  // 格子里选中文字：出现格式项，加粗只作用在这一格
  await setDoc(fixture)
  const redAt = await select('红色', 0, 2)
  menu = await rightClick(await textPoint('红色', 1))
  check('格子里选中文字时出现格式项', !!find(menu, L('加粗', 'Bold')), labels(menu))
  await clickMenu([L('加粗', 'Bold')])
  await sleep(100)
  check('格子里加粗只改这一格', (await doc()).includes('| 苹果 | 3 | **红色** |'), (await doc()).split('\n').slice(4, 8))

  // 转换命令不带 userEvent，也要和输入共用同一套围栏保护。
  {
    const source = '目标文字\n\n正文\n\n```js\n3333\n```\n\n结尾'
    const wrapped = '```\n目标文字\n```' + source.slice('目标文字'.length)
    await setDoc(source)
    await rightClick(await textPoint('目标文字', 1))
    await clickMenu([L('转换为', 'Turn Into'), L('代码块', 'Code Block')])
    const verify = async (label, expected) => {
      await sleep(120)
      const lines = await evaluate(`[...v.contentDOM.querySelectorAll('.cm-line.cm-md-codeblock')].map(e => e.textContent)`)
      check(label, await doc() === expected && lines.includes('3333') && !lines.includes('正文') && !lines.includes('结尾'), [await doc(), lines])
    }
    await verify('转换代码块完整且后文独立', wrapped)
    for (const redo of [false, true]) {
      for (const type of ['keyDown', 'keyUp']) {
        await send('Input.dispatchKeyEvent', { type, key: redo ? 'Z' : 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: redo ? 12 : 4 })
      }
      await verify(redo ? '重做仍完整' : '一次撤销恢复正文', redo ? wrapped : source)
    }
  }

  // 6. 代码块
  await setDoc(fixture)
  menu = await rightClick(await textPoint('const a', 2))
  check('代码块右键给出复制代码', !!find(menu, L('复制代码', 'Copy Code')), labels(menu))
  await clickMenu([L('复制代码', 'Copy Code')])
  await sleep(150)
  check('复制代码不带围栏', (await clipboard()).text === 'const a = 1', await clipboard())
  // 代码块的「转换为」只开放「正文」：去掉围栏，代码留作正文
  menu = await rightClick(await textPoint('const a', 2))
  const turn = find(menu, L('转换为', 'Turn Into'))?.submenu
  check('代码块右键有转换为，只有正文可点', find(turn, L('正文', 'Text'))?.enabled !== false && find(turn, L('标题 1', 'Heading 1'))?.enabled === false && find(turn, L('代码块', 'Code Block'))?.checked === true, turn)
  await clickMenu([L('转换为', 'Turn Into'), L('正文', 'Text')])
  await sleep(100)
  check('代码块转回正文去掉围栏', (await doc()).includes('\nconst a = 1\n') && !(await doc()).includes('```js\nconst a'), await doc())

  // 代码块自动缩进：缩进已对时置灰；缩歪了点一下按语言重排，一步撤销
  check('代码块缩进已对时自动缩进置灰', find(menu, L('自动缩进', 'Auto Indent'))?.enabled === false, labels(menu))
  await setDoc('```js\nfunction f() {\nif (a) {\nreturn 1\n}\n}\n```\n\n```python\ndef g():\n    pass\n```\n')
  menu = await rightClick(await textPoint('return 1', 2))
  check('缩歪的 JS 代码块给出可点的自动缩进', find(menu, L('自动缩进', 'Auto Indent'))?.enabled === true, labels(menu))
  await clickMenu([L('自动缩进', 'Auto Indent')])
  await sleep(150)
  check('自动缩进按两格重排', (await doc()).startsWith('```js\nfunction f() {\n  if (a) {\n    return 1\n  }\n}\n```'), await doc())
  menu = await rightClick(await textPoint('pass', 1))
  check('Python 代码块的自动缩进置灰', !!find(menu, L('复制代码', 'Copy Code')) && find(menu, L('自动缩进', 'Auto Indent'))?.enabled === false, labels(menu))

  // 格式化表格源码：竖线对齐，再右键置灰
  await setDoc(fixture)
  menu = await rightClick(await pointOf(`(() => { const r = ${cell([1, 1])}.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`))
  check('没对齐的表格给出可点的格式化表格源码', find(menu, L('格式化表格源码', 'Format Table Source'))?.enabled === true, labels(menu))
  await clickMenu([L('格式化表格源码', 'Format Table Source')])
  await sleep(150)
  // 每根竖线所在的显示列（汉字算两格）
  const pipeColumns = line => { let col = 0; const cols = []; for (const ch of line) { if (ch === '|') cols.push(col); col += /\p{Script=Han}/u.test(ch) ? 2 : 1 } return cols.join(',') }
  const tableLines = (await doc()).split('\n').filter(line => line.startsWith('|'))
  check('格式化后每行竖线位置一致', tableLines.length === 4 && tableLines.every(line => pipeColumns(line) === pipeColumns(tableLines[0])), tableLines)
  menu = await rightClick(await pointOf(`(() => { const r = ${cell([1, 1])}.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`))
  check('格式化后再右键置灰', find(menu, L('格式化表格源码', 'Format Table Source'))?.enabled === false, labels(menu))

  // 7. 公式块：右键不把光标送进去
  await setDoc(fixture)
  const beforeMath = await selection()
  menu = await rightClick(await elementPoint('.cm-md-math[data-source-from], .cm-md-math-block[data-source-from]'))
  check('公式右键给出复制 LaTeX', !!find(menu, L('复制 LaTeX', 'Copy LaTeX')), labels(menu))
  const afterMath = await selection()
  check('公式右键不移动光标', afterMath.head === beforeMath.head, { beforeMath, afterMath })
  await clickMenu([L('复制 LaTeX', 'Copy LaTeX')])
  await sleep(150)
  check('复制 LaTeX 不带 $$', (await clipboard()).text === 'E = mc^2', await clipboard())

  // 8. 图片
  await setDoc(fixture)
  await sleep(300)
  menu = await rightClick(await elementPoint('.cm-md-image img'))
  check('图片右键给出显示、复制图片、复制地址', labels(menu).length > 5 && !!find(menu, L('复制图片', 'Copy Image')) && !!find(menu, L('复制图片地址', 'Copy Image Address')), labels(menu))
  await clickMenu([L('复制图片地址', 'Copy Image Address')])
  await sleep(150)
  check('复制图片地址是文件里写的地址', (await clipboard()).text === 'picture.svg', await clipboard())

  // 9. 插入：段中插入不劈开段落
  await setDoc(fixture)
  menu = await rightClick(await textPoint('最后一段在这里', 3))
  await clickMenu([L('插入', 'Insert'), L('表格', 'Table')])
  await sleep(100)
  const inserted = await doc()
  check('段中插入表格，段落保持完整、表格在段后', inserted.includes('最后一段在这里。\n\n|') && /\n\|[^\n]*\|[^\n]*\|[^\n]*\|\n\|\s*-/.test(inserted), inserted.slice(-120))

  // 10. 键盘呼出（Shift+F10）
  await setDoc(fixture)
  await select('第一段', 1)
  await mainEval('globalThis.__lastMenu = null')
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'F10', code: 'F10', windowsVirtualKeyCode: 121, modifiers: 8 })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'F10', code: 'F10', windowsVirtualKeyCode: 121, modifiers: 8 })
  await sleep(150)
  const keyboardMenu = await readMenu()
  const keyboardAt = await mainEval('globalThis.__lastMenuOptions')
  check('Shift+F10 在光标下方打开菜单', !!keyboardMenu && typeof keyboardAt?.x === 'number' && typeof keyboardAt?.y === 'number', keyboardAt)

  // 11. 菜单栏的标题快捷键走同一个命令
  await setDoc(fixture)
  await select('最后一段', 1)
  await mainEval(`(() => {
    const { Menu, BrowserWindow } = ${ELECTRON}
    const find = items => { for (const item of items) { if (item.accelerator === 'CmdOrCtrl+3') return item; const hit = item.submenu && find(item.submenu.items); if (hit) return hit } }
    const item = find(Menu.getApplicationMenu().items)
    const win = BrowserWindow.getAllWindows()[0]
    item.click(undefined, win, win.webContents)
  })()`)
  await sleep(150)
  check('菜单栏 ⌘3 把段落转成标题 3', (await doc()).includes('\n### 最后一段在这里。'), (await doc()).slice(-40))

  // 12. 菜单开着时文档被换掉（外部改写、重新载入）：这次菜单的项作废，不拿旧位置改新文档
  await setDoc('前 [link](https://example.com/a) 后\n')
  menu = await rightClick(await textPoint('link', 2))
  await evaluate(`v.dispatch({changes:{from:0,to:v.state.doc.length,insert:'012345678901234567890123456789'}}); 1`)
  await clickMenu([L('取消链接', 'Remove Link')])
  await sleep(100)
  check('文档变了之后点旧菜单不改文档', (await doc()) === '012345678901234567890123456789', await doc())

  // 13. 选区从链接文字延伸到正文，在链接上右键：保留选区，同时给出链接项（按点中的位置找对象）
  await setDoc('[link](https://example.com/a) end here\n')
  await select('link', 0, 'link](https://example.com/a) end'.length)
  menu = await rightClick(await textPoint('link', 2))
  const keptSelection = await selection()
  check('选区保留且给出链接项', keptSelection.anchor !== keptSelection.head && !!find(menu, L('打开链接', 'Open Link')) && !!find(menu, L('加粗', 'Bold')), labels(menu))

  // 14. 有序列表中间一项转标题：后面的编号不被重排
  await setDoc('7. alpha\n8. beta\n9. gamma\n')
  menu = await rightClick(await textPoint('beta', 1))
  await clickMenu([L('转换为', 'Turn Into'), L('标题 1', 'Heading 1')])
  await sleep(100)
  check('列表中间项转标题保留后面的编号', (await doc()).includes('9. gamma'), await doc())

  // 15. 引用里的代码块：复制代码取整块，空行不带 >
  await setDoc('> ```js\n> const a = 1\n>\n> const b = 2\n> ```\n')
  menu = await rightClick(await textPoint('const a', 2))
  await clickMenu([L('复制代码', 'Copy Code')])
  await sleep(150)
  check('引用里的代码块复制整块', (await clipboard()).text === 'const a = 1\n\nconst b = 2', await clipboard())

  // 16. 地址带空格的图片：复制图片地址是完整的
  await setDoc('![图](<picture copy.svg>)\n\n结尾\n')
  menu = await rightClick(await elementPoint('.cm-md-image img'))
  await clickMenu([L('复制图片地址', 'Copy Image Address')])
  await sleep(150)
  check('带空格的图片地址复制完整', (await clipboard()).text === 'picture copy.svg', await clipboard())

  // 17. 插入：表格里、没闭合的围栏里插不进去，菜单置灰
  await setDoc(fixture)
  menu = await rightClick(await pointOf(`(() => { const r = ${cell([1, 1])}.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`))
  check('表格里的插入项置灰', find(find(menu, L('插入', 'Insert'))?.submenu, L('表格', 'Table'))?.enabled === false, find(menu, L('插入', 'Insert')))
  // 新写入的围栏会在编辑事务内配对。这里模拟打开本来就未闭合的文件。
  const unclosed = '前文\n\n```js\nconst a = 1\n'
  await evaluate(`v.setState(v.state.constructor.create({doc:${JSON.stringify(unclosed)},extensions:v.state.config.base})); v.focus(); 1`)
  check('载入未闭合文件保留原文', await doc() === unclosed, await doc())
  menu = await rightClick(await textPoint('const a', 2))
  check('没闭合的围栏里插入项置灰', find(find(menu, L('插入', 'Insert'))?.submenu, L('分隔线', 'Divider'))?.enabled === false, find(menu, L('插入', 'Insert')))

  // 18. 源码模式：同一份菜单，命令改的是看得见的文本框，一步撤销
  await setDoc('第一段\n\n第二段\n')
  await mainEval(`(() => {
    const { Menu, BrowserWindow } = ${ELECTRON}
    const find = items => { for (const item of items) { if (/源码|Source/.test(item.label ?? '') && item.click) return item; const hit = item.submenu && find(item.submenu.items); if (hit) return hit } }
    const win = BrowserWindow.getAllWindows()[0]
    find(Menu.getApplicationMenu().items).click(undefined, win, win.webContents)
  })()`)
  await sleep(300)
  const sourceValue = () => evaluate(`document.getElementById('source-editor').value`)
  check('进入源码模式', await evaluate(`document.getElementById('source-editor').classList.contains('visible')`))
  const sourcePoint = await pointOf(`(() => { const t = document.getElementById('source-editor'); t.focus(); const r = t.getBoundingClientRect(); return { x: r.left + 40, y: r.top + 12 } })()`)
  menu = await rightClick(sourcePoint)
  check('源码模式右键有转换为和插入', !!find(menu, L('转换为', 'Turn Into')) && !!find(menu, L('插入', 'Insert')), labels(menu))
  await evaluate(`(() => { const t = document.getElementById('source-editor'); t.focus(); t.setSelectionRange(t.value.indexOf('第二段') + 1, t.value.indexOf('第二段') + 1); return 1 })()`)
  await mainEval(`(() => {
    const { Menu, BrowserWindow } = ${ELECTRON}
    const find = items => { for (const item of items) { if (item.accelerator === 'CmdOrCtrl+3') return item; const hit = item.submenu && find(item.submenu.items); if (hit) return hit } }
    const win = BrowserWindow.getAllWindows()[0]
    find(Menu.getApplicationMenu().items).click(undefined, win, win.webContents)
  })()`)
  await sleep(150)
  check('源码模式下 ⌘3 改的是文本框', (await sourceValue()).includes('### 第二段'), await sourceValue())
  await evaluate(`(() => { const t = document.getElementById('source-editor'); t.focus(); document.execCommand('undo'); return 1 })()`)
  await sleep(100)
  check('源码模式下一步撤销', (await sourceValue()) === '第一段\n\n第二段\n', await sourceValue())

  const setSource = (text, from, to = from) => evaluate(`(() => { const t = document.getElementById('source-editor'); t.focus(); t.value = ${JSON.stringify(text)}; t.dispatchEvent(new Event('input', { bubbles: true })); t.setSelectionRange(${from}, ${to}, 'backward'); return 1 })()`)
  const clickAppMenu = accelerator => mainEval(`(() => {
    const { Menu, BrowserWindow } = ${ELECTRON}
    const find = items => { for (const item of items) { if (item.accelerator === ${JSON.stringify(accelerator)}) return item; const hit = item.submenu && find(item.submenu.items); if (hit) return hit } }
    const win = BrowserWindow.getAllWindows()[0]
    find(Menu.getApplicationMenu().items).click(undefined, win, win.webContents)
  })()`)

  // 19. 源码模式的格式命令：菜单栏 ⌘B 和右键「加粗」都改文本框（反向选区）
  await setSource('alpha beta\n', 0, 5)
  await clickAppMenu('CmdOrCtrl+B')
  await sleep(150)
  check('源码模式菜单栏 ⌘B 加粗选区', (await sourceValue()) === '**alpha** beta\n', await sourceValue())
  await setSource('alpha beta\n', 6, 10)
  await mainEval('globalThis.__lastMenu = null')
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'F10', code: 'F10', windowsVirtualKeyCode: 121, modifiers: 8 })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'F10', code: 'F10', windowsVirtualKeyCode: 121, modifiers: 8 })
  await sleep(150)
  menu = await readMenu()
  if (find(menu, L('加粗', 'Bold'))) {
    await clickMenu([L('加粗', 'Bold')])
    await sleep(150)
  }
  check('源码模式右键加粗', (await sourceValue()) === 'alpha **beta**\n', { value: await sourceValue(), menu: labels(menu) })

  // 20. 源码模式输入法组字中右键：先提交组字，命令结果不被上屏盖掉
  await setSource('start\n', 0)
  await send('Input.imeSetComposition', { text: 'nihao', selectionStart: 5, selectionEnd: 5 })
  await sleep(80)
  menu = await rightClick(await pointOf(`(() => { const r = document.getElementById('source-editor').getBoundingClientRect(); return { x: r.left + 30, y: r.top + 12 } })()`))
  await clickMenu([L('转换为', 'Turn Into'), L('标题 2', 'Heading 2')])
  await sleep(150)
  await send('Input.insertText', { text: '你好' })
  await sleep(100)
  check('组字中右键转标题：组字先上屏，标题标记保留', (await sourceValue()).includes('## nihaostart'), await sourceValue())

  // 21. 源码模式的文内链接「打开链接」跳到源码里的标题
  await setSource('[go](#new-heading)\n\n' + '填充\n\n'.repeat(40) + '# New Heading\n', 1)
  menu = await rightClick(await pointOf(`(() => { const r = document.getElementById('source-editor').getBoundingClientRect(); return { x: r.left + 24, y: r.top + 12 } })()`))
  await clickMenu([L('打开链接', 'Open Link')])
  await sleep(150)
  check('源码模式打开文内链接跳到标题', await evaluate(`(() => { const t = document.getElementById('source-editor'); return t.value.slice(t.selectionStart).startsWith('# New Heading') || t.value.lastIndexOf('\\n', t.selectionStart - 1) + 1 === t.value.indexOf('# New Heading') })()`), await evaluate(`document.getElementById('source-editor').selectionStart`))

  // 22. 源码模式表格里 ⌥↓ 移动行；Shift+F10 菜单出在光标处
  await setSource('| a | b |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |\n', 26)
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40, modifiers: 1 })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40, modifiers: 1 })
  await sleep(150)
  check('源码模式 ⌥↓ 下移表格行', (await sourceValue()) === '| a | b |\n| --- | --- |\n| 3 | 4 |\n| 1 | 2 |\n', await sourceValue())
  await mainEval('globalThis.__lastMenu = null; globalThis.__lastMenuOptions = null')
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'F10', code: 'F10', windowsVirtualKeyCode: 121, modifiers: 8 })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'F10', code: 'F10', windowsVirtualKeyCode: 121, modifiers: 8 })
  await sleep(150)
  const sourceAnchor = await mainEval('globalThis.__lastMenuOptions')
  check('源码模式 Shift+F10 在光标处打开菜单', !!(await readMenu()) && Number.isFinite(sourceAnchor?.x) && Number.isFinite(sourceAnchor?.y), sourceAnchor)

  const keyMenu = async () => {
    await mainEval('globalThis.__lastMenu = null; globalThis.__lastMenuOptions = null')
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'F10', code: 'F10', windowsVirtualKeyCode: 121, modifiers: 8 })
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'F10', code: 'F10', windowsVirtualKeyCode: 121, modifiers: 8 })
    await sleep(150)
    return readMenu()
  }

  // 22b. 源码模式的行内公式：复制 LaTeX
  await setSource('看 $x^2$ 这里\n', 4)
  menu = await keyMenu()
  check('源码模式行内公式给出复制 LaTeX', !!find(menu, L('复制 LaTeX', 'Copy LaTeX')), labels(menu))
  if (find(menu, L('复制 LaTeX', 'Copy LaTeX'))) {
    await clickMenu([L('复制 LaTeX', 'Copy LaTeX')])
    await sleep(150)
    check('源码模式复制 LaTeX 不带 $', (await clipboard()).text === 'x^2', await clipboard())
  }

  // 22c. 源码模式表格里 ⌘↩ 在下方插入行（菜单上显示的快捷键）
  await setSource('| a | b |\n| --- | --- |\n| 1 | 2 |\n', 26)
  await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 4 })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 4 })
  await sleep(150)
  check('源码模式 ⌘↩ 在表格下方插入行', (await sourceValue()).split('\n').filter(line => line.startsWith('|')).length === 4, await sourceValue())

  // 22d. 反向选区：Shift+F10 的菜单出在光标那一头（前端），不是选区末端
  const multi = '第一行\n第二行\n第三行\n'
  await setSource(multi, 0, multi.indexOf('第三行') + 2)
  await keyMenu()
  const backwardAt = await mainEval('globalThis.__lastMenuOptions')
  await evaluate(`(() => { const t = document.getElementById('source-editor'); t.setSelectionRange(0, ${multi.indexOf('第三行') + 2}, 'forward'); return 1 })()`)
  await keyMenu()
  const forwardAt = await mainEval('globalThis.__lastMenuOptions')
  check('反向选区的菜单出在前端', Number.isFinite(backwardAt?.y) && Number.isFinite(forwardAt?.y) && backwardAt.y < forwardAt.y, { backwardAt, forwardAt })

  // 22e. 剪贴板项也走会话：正常时复制选区；菜单开着时文本框被改了，「剪切」不动它
  await setSource('alpha beta\n', 0, 5)
  menu = await keyMenu()
  await clickMenu([L('复制', 'Copy')])
  await sleep(150)
  check('源码模式右键复制选区', (await clipboard()).text === 'alpha', await clipboard())
  await setSource('alpha beta\n', 0, 5)
  menu = await keyMenu()
  await evaluate(`(() => { const t = document.getElementById('source-editor'); t.value = 'changed text\\n'; t.dispatchEvent(new Event('input', { bubbles: true })); t.setSelectionRange(0, 7); return 1 })()`)
  await clickMenu([L('剪切', 'Cut')])
  await sleep(150)
  check('文本框变了之后旧菜单的剪切作废', (await sourceValue()) === 'changed text\n', await sourceValue())

  // 22f. 右键剪切把选区剪进剪贴板；右键粘贴把剪贴板写回来（走编辑面自己的粘贴，一步撤销）
  await setSource('alpha beta\n', 0, 5)
  menu = await keyMenu()
  await clickMenu([L('剪切', 'Cut')])
  await sleep(150)
  check('源码模式右键剪切', (await sourceValue()) === ' beta\n' && (await clipboard()).text === 'alpha', { value: await sourceValue(), clip: await clipboard() })
  await setSource('xx yy\n', 3, 5)
  menu = await keyMenu()
  await clickMenu([L('粘贴', 'Paste')])
  await sleep(300)
  check('源码模式右键粘贴替换选区', (await sourceValue()) === 'xx alpha\n', await sourceValue())

  // 22f2. 粘贴要等主进程读剪贴板：读回来之前文本框变了，就不粘
  await setSource('alpha beta\n', 0, 5)
  menu = await keyMenu()
  await mainEval(`(() => {
    const read = __menuClipboard.read
    __menuClipboard.read = function () { __menuClipboard.read = read; return new Promise(resolve => setTimeout(() => resolve(read.call(__menuClipboard)), 400)) }
  })()`)
  await clickMenu([L('粘贴', 'Paste')])
  await sleep(100)
  await evaluate(`(() => { const t = document.getElementById('source-editor'); t.value = 'other words\\n'; t.dispatchEvent(new Event('input', { bubbles: true })); t.setSelectionRange(0, 5); return 1 })()`)
  await sleep(600)
  check('读剪贴板期间文本框变了，粘贴作废', (await sourceValue()) === 'other words\n', await sourceValue())

  // 22f3. 剪贴板里只有 HTML：「粘贴为纯文本」没有可粘的，不能把选区删掉
  await mainEval(`__menuClipboard.write([new ClipboardItem({ 'text/html': new Blob(['<b>x</b>'], { type: 'text/html' }) })])`)
  await setSource('KEEP this\n', 0, 4)
  menu = await keyMenu()
  await clickMenu([L('粘贴为纯文本', 'Paste as Plain Text')])
  await sleep(300)
  check('只有 HTML 时纯文本粘贴不删选区', (await sourceValue()) === 'KEEP this\n', await sourceValue())

  // 22f4. 表格格子里的链接：菜单同时给链接项和表格项
  const linkTable = '| a | b |\n| --- | --- |\n| [label](https://a.test) | c |\n'
  await setSource(linkTable, linkTable.indexOf('label') + 2)
  menu = await keyMenu()
  check('格内链接给出链接项和表格项', !!find(menu, L('打开链接', 'Open Link')) && !!find(menu, L('删除表格', 'Delete Table')), labels(menu))

  const mathTable = '| a | b |\n| --- | --- |\n| $x + y$ | c |\n'
  await setSource(mathTable, mathTable.indexOf('x +') + 1)
  menu = await keyMenu()
  check('格内公式保留复制 LaTeX 并隐藏转换为',
    !!find(menu, L('复制 LaTeX', 'Copy LaTeX')) && !find(menu, L('转换为', 'Turn Into')), labels(menu))

  // 22g. 块公式可以跨空行：源码模式在第二段里也给「复制 LaTeX」，内容和渲染认的是同一段
  const blockMath = '$$\nx+1\n\ny+2\n$$\n'
  await setSource(blockMath, blockMath.indexOf('y+'))
  menu = await keyMenu()
  check('源码模式跨空行块公式给出复制 LaTeX', !!find(menu, L('复制 LaTeX', 'Copy LaTeX')), labels(menu))
  if (find(menu, L('复制 LaTeX', 'Copy LaTeX'))) {
    await clickMenu([L('复制 LaTeX', 'Copy LaTeX')])
    await sleep(150)
    check('跨空行块公式复制完整', (await clipboard()).text === 'x+1\n\ny+2', await clipboard())
  }

  // 23. 切换模式后点旧菜单：不改任何一边
  await setSource('[abc](https://example.test)\n', 2)
  menu = await rightClick(await pointOf(`(() => { const r = document.getElementById('source-editor').getBoundingClientRect(); return { x: r.left + 24, y: r.top + 12 } })()`))
  await mainEval(`(() => {
    const { Menu, BrowserWindow } = ${ELECTRON}
    const find = items => { for (const item of items) { if (/源码|Source/.test(item.label ?? '') && item.click) return item; const hit = item.submenu && find(item.submenu.items); if (hit) return hit } }
    const win = BrowserWindow.getAllWindows()[0]
    find(Menu.getApplicationMenu().items).click(undefined, win, win.webContents)
  })()`)
  await sleep(300)
  await clickMenu([L('取消链接', 'Remove Link')])
  await sleep(150)
  check('切换模式后旧菜单作废', (await doc()) === '[abc](https://example.test)\n', await doc())

  check('运行时没有异常', errors.length === 0, errors)
  console.log(`\n${passed} 项通过，${failed} 项失败`)
  if (failed) process.exitCode = 1
} finally {
  // 剪贴板放回去：中途失败也要放（写在 finally 里，关调试连接之前）
  try { await restoreClipboard?.() } catch {}
  ws?.close()
  mainWS?.close()
  child.kill('SIGTERM')
  stopVerifyApp(udd)
}
