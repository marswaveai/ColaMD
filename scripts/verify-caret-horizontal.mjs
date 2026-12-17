// 默认离屏。macOS 加 --system 时使用系统前台按键，焦点离开测试进程立即终止。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { withCaretEditor } from './caret-editor.mjs'

const system = process.argv.includes('--system')
const osascript = script => execFileSync('osascript', ['-e', 'tell application "System Events"\n' + script + '\nend tell'])
const keys = { R: ['ArrowRight', 39, 124], L: ['ArrowLeft', 37, 123], U: ['ArrowUp', 38, 126], D: ['ArrowDown', 40, 125] }
const modifiers = { S: ['shift', 8], A: ['option', 1], M: ['command', 4] }

// 从正文 Text 节点独立量字形。只比较 CM 坐标和光标层会漏掉两者一起跳到按钮的错误。
function measure() {
  const r = v.state.selection.main
  const cursor = document.querySelector('.cm-cursor')?.getBoundingClientRect()
  const boxes = [...document.querySelectorAll('.cm-selectionBackground')].map(el => {
    const b = el.getBoundingClientRect()
    return [b.left, b.right, b.top, b.bottom]
  })
  const edges = []
  const walker = document.createTreeWalker(v.contentDOM, NodeFilter.SHOW_TEXT)
  for (let node; (node = walker.nextNode());) {
    if (!node.length || node.parentElement.closest('[contenteditable=false], .cm-md-li-marker')) continue
    const start = v.posAtDOM(node)
    if (v.state.sliceDoc(start, start + node.length) !== node.data) continue
    for (const pos of new Set([r.head, r.anchor])) {
      const offset = pos - start
      if (offset < 0 || offset > node.length) continue
      const range = document.createRange()
      range.setStart(node, offset)
      range.collapse(true)
      const { x, top, bottom, height } = range.getBoundingClientRect()
      if (height) edges.push({ pos, x, top, bottom })
    }
  }
  // 空代码行和公式旁的空行没有字形，按行内容盒的左边界验。
  if (r.empty && !edges.length) {
    const { node } = v.domAtPos(r.head)
    const line = (node.parentElement?.closest('.cm-line') ?? node.closest?.('.cm-line'))
    if (line) {
      const rect = line.getBoundingClientRect(), style = getComputedStyle(line)
      const x = rect.x + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft)
      edges.push({ pos: r.head, x, top: rect.top, bottom: rect.bottom })
    }
  }
  const coords = v.coordsAtPos(r.head, r.assoc || 1)
  return { line: v.state.doc.lineAt(r.head).number, head: r.head, anchor: r.anchor, x: cursor?.left, y: cursor?.top, bottom: cursor?.bottom,
    cm: coords?.left, edges, boxes }
}

await withCaretEditor('caret-horizontal', async ({ send, evaluate, reset, settle, pid }) => {
  if (system) osascript('set frontmost of (first process whose unix id is ' + pid + ') to true\ndelay 0.3')
  async function press(combo) {
    const [key, windowsVirtualKeyCode, mac] = keys[combo.at(-1)]
    const mods = [...combo.slice(0, -1)].map(m => modifiers[m])
    if (system) {
      const using = mods.length ? ' using {' + mods.map(([name]) => name + ' down').join(', ') + '}' : ''
      osascript('if (unix id of (first process whose frontmost is true)) is not ' + pid + ' then error "测试窗口失焦"\nkey code ' + mac + using)
    } else {
      for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', {
        type, key, code: key, windowsVirtualKeyCode, modifiers: mods.reduce((n, [, bit]) => n | bit, 0),
      })
    }
    await settle()
  }

  const failures = []
  const near = (a, b) => Math.abs(a - b) <= 2
  async function check(name, doc, start, steps) {
    await reset(doc, start)
    const path = [], errors = []
    for (const [key, head, anchor = head] of [['', start], ...steps]) {
      if (key) await press(key)
      const p = await evaluate('(' + measure + ')()')
      const prev = path.at(-1)
      path.push({ key, ...p })
      const fail = reason => errors.push(path.length + ' ' + key + ' ' + reason)
      if (p.head !== head || p.anchor !== anchor) fail('应为 ' + anchor + '→' + head)
      if (anchor === head) {
        if (!near(p.x, p.cm)) fail('坐标与光标层不一致')
        if (!p.edges.some(e => near(e.x, p.x) && e.top < p.bottom && e.bottom > p.y)) fail('偏离正文')
        if (prev && (key === 'R' || key === 'L')) {
          const dir = key === 'R' ? 1 : -1
          if (!(dir * (head - prev.head) > 0)) fail('没有前进')
          const sameLine = prev.line === p.line
          if (sameLine ? dir * (p.x - prev.x) <= 0 : dir * (p.y - prev.y) <= 0) fail('光标未沿阅读顺序移动')
        }
      } else {
        if (!p.boxes.length) fail('没有选区')
        for (const edge of p.edges) {
          const side = edge.pos === Math.min(anchor, head) ? 0 : 1
          // 跨行只选中换行时，下一行不能多画一条色带。
          if (side === 1 && doc[edge.pos - 1] === '\n') {
            if (p.boxes.some(b => b[2] < edge.bottom && b[3] > edge.top)) fail('行首多画了选区')
            continue
          }
          if (!p.boxes.some(b => near(b[side], edge.x) && b[2] < edge.bottom && b[3] > edge.top)) fail('选区边缘错位')
        }
      }
    }
    assert.equal(await evaluate('v.state.doc.toString()'), doc)
    console.log(JSON.stringify({ name, errors, path }))
    if (errors.length) failures.push([name, errors])
  }
  // ¦ 标出每个合法停点，整条路径反向重走，逐一核对往返。
  async function walk(name, marked) {
    const parts = marked.split('¦')
    let offset = 0
    const stops = parts.slice(0, -1).map(part => offset += part.length)
    await check(name, parts.join(''), stops[0], [
      ...stops.slice(1).map(p => ['R', p]), ...stops.slice(0, -1).reverse().map(p => ['L', p]),
    ])
  }
  const f = '~~~'
  const ticks = '```'
  const original = '前文\n\n' + ticks + 'js\nconst b = 2\n' + ticks + '\n\n后文\n'
  await check('信息串', original, 8, [['R',9], ['L',8], ['MR',9], ['ML',7], ['MR',9], ['SL',8,9]])
  await check('信息串选区', original, 7, [['SR',8,7], ['SR',9,7], ['SL',8,7], ['SL',7]])
  for (const prefix of ['', '> ', '- ']) {
    const indent = prefix === '- ' ? '  ' : prefix
    await walk(prefix + '围栏', '甲¦\n\n' + prefix + f + '¦j¦s¦\n' + indent + '¦a¦b¦\n' + indent + '¦c¦d¦\n' + indent + f + '\n\n¦乙¦')
  }
  await walk('空块', '甲¦\n\n¦~¦~¦~¦\n¦~~~\n\n¦乙¦')
  for (const [name, marked] of [
    ['链接','[b¦c](url)'], ['强调','*b¦c*'], ['加粗','**b¦c**'], ['删除线','~~b¦c~~'],
    ['代码','`b¦c`'], ['高亮','==b¦c=='], ['嵌套','[**b¦c**](url)'], ['脚注','[^note]'],
    ['图片','![图](data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==)'],
    ['行内公式','$¦x¦+¦y¦$'],
  ]) await walk(name, '¦a¦' + marked + '¦d¦')
  for (const prefix of ['', '# ', '- ', '1. ', '- [ ] ', '> ', '> > ', '> - [x] ']) {
    await walk(prefix + '段首', '甲¦\n\n' + prefix + '¦乙¦丙¦')
  }
  await walk('表格', '| ¦a¦b¦ | ¦c¦d¦ |\n| --- | --- |\n| ¦e¦f¦ | ¦g¦h¦ |')
  await walk('块公式', '甲¦\n¦\n¦$¦$¦\n¦x¦y¦\n¦$¦$¦\n¦\n¦乙¦')
  await walk('HTML', '甲¦\n\n¦<¦d¦i¦v¦>¦x¦<¦/¦d¦i¦v¦>¦\n\n¦乙¦')
  await walk('Mermaid', '甲¦\n\n~~~¦m¦e¦r¦m¦a¦i¦d¦\n¦g¦r¦a¦p¦h¦ ¦T¦D¦\n~~~\n\n¦乙¦')
  await check('上下', 'ab\n\ncd', 1, [['D',5], ['U',1]])
  await check('按词', 'abc def', 0, [['AR',3], ['AR',7], ['AL',4], ['AL',0], ['SAR',3,0]])
  await check('跨链接', 'a[bc](url)d', 1, [['AR',10], ['AL',1]])
  await check('选链接文字', 'a[bc](url)d', 1, [['SR',3,2], ['SR',4,2], ['SL',3,2]])
  await check('表格选区', '| ab | cd |\n| --- | --- |', 2, [['SR',3,2], ['SR',4,2]])
  await check('列表选区', '- abc', 5, [['SML',2,5]])
  await check('选择强调', 'a**bc**d', 7, [['SL',4,5], ['SL',3,5], ['SR',4,5]])
  await check('选脚注', 'a[^1]b', 1, [['SR',5,1], ['SL',1]])
  await check('选择代码末行', original, 20, [['SR',21,20], ['SL',20]])
  await check('选择段落', '甲乙\n\n丙丁', 1, [['SR',2,1], ['SR',4,1], ['SR',5,1]])
  await check('选公式', 'a$x$b', 1, [['SR',4,1], ['SL',1]])
  // RTL 段内部向右时源码偏移递减。逐步检查视觉位置，选区只应覆盖一个字形。
  for (const [doc, from, to, after] of [
    ['中 **שלום** EN', 4, 8, 10], ['中 [שלום](url) EN', 3, 7, 13], ['中 `مرحبا` EN', 3, 8, 9],
  ]) {
    await reset(doc, 2)
    const positions = [2, ...Array.from({ length: to - from - 1 }, (_, i) => to - 1 - i), after]
    const xs = []
    for (const pos of positions) {
      if (xs.length) await press('R')
      const p = await evaluate('(' + measure + ')()')
      assert.equal(p.head, pos, doc)
      if (xs.length) assert.ok(p.x > xs.at(-1), doc)
      xs.push(p.x)
    }
    for (let i = positions.length - 2; i >= 0; i--) {
      await press('L')
      const p = await evaluate('(' + measure + ')()')
      assert.equal(p.head, positions[i], doc)
      assert.ok(near(p.x, xs[i]), doc)
    }
    await press('SR')
    const selected = await evaluate('(' + measure + ')()')
    assert.deepEqual([selected.anchor, selected.head], [to, to - 1])
    assert.equal(selected.boxes.length, 1)
    assert.ok(near(selected.boxes[0][1], xs[1]) && selected.boxes[0][0] >= xs[0] - 2)
    await press('SL')
    assert.equal(await evaluate('v.state.selection.main.head'), 2)
    await press('AR')
    assert.equal(await evaluate('v.state.selection.main.head'), after)
    await press('AL')
    assert.equal(await evaluate('v.state.selection.main.head'), 2)
    assert.equal(await evaluate('v.state.doc.toString()'), doc)
    console.log(JSON.stringify({ doc, positions, xs, selected }))
  }
  // 表格每一列独立折行，行尾不能跑到邻格。按实际第二行首字确定第一行末尾。
  const longTable = '| ' + '测试'.repeat(100) + ' | b |\n| --- | --- |'
  await reset(longTable, 5)
  const boundary = await evaluate(`(() => {
    const top = v.coordsAtPos(2).top
    for (let i = 3; i < 202; i++) if (v.coordsAtPos(i, 1).top > top + 5) return i
  })()`)
  assert.ok(boundary > 5)
  await press('MR')
  assert.equal(await evaluate('v.state.selection.main.head'), boundary)
  await press('SML')
  assert.deepEqual(await evaluate('[v.state.selection.main.anchor,v.state.selection.main.head]'), [boundary, 2])
  assert.equal(await evaluate('v.state.doc.toString()'), longTable)
  // 真点击，拦截写入以免覆盖用户剪贴板。按钮出现前后都以文字为定位基准。
  for (const dark of [false, true]) {
    await evaluate("document.body.classList.toggle('theme-dark', " + dark + ")")
    await reset(original, 9)
    const mouse = (type, x, y) => send('Input.dispatchMouseEvent', {
      type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: 1,
    })
    await mouse('mouseMoved', 10, 10)
    const [x, y, left, top] = await evaluate(`(() => {
      const button = document.querySelector('.code-copy-btn')
      const b = button.getBoundingClientRect()
      const line = button.closest('.cm-line').getBoundingClientRect()
      if (Math.abs(line.right - b.right - 6) > 2 || button.parentElement.offsetWidth) throw Error('按钮脱离行尾锚点')
      window.copied = null
      navigator.clipboard.writeText = async text => { window.copied = text }
      return [b.x + b.width / 2, b.y + b.height / 2, line.left + 30, line.top + 10]
    })()`)
    const opacity = async () => {
      await evaluate('new Promise(r => setTimeout(r, 200))')
      return evaluate("getComputedStyle(document.querySelector('.code-copy-btn')).opacity")
    }
    assert.equal(await opacity(), '0')
    await mouse('mouseMoved', left, top)
    assert.equal(await opacity(), '1')
    await mouse('mouseMoved', x, y)
    assert.equal(await opacity(), '1')
    const p = await evaluate('(' + measure + ')()')
    assert.ok(p.edges.some(e => near(e.x, p.x)))
    await mouse('mousePressed', x, y)
    await mouse('mouseReleased', x, y)
    await settle()
    assert.equal(await evaluate('window.copied'), 'const b = 2')
    assert.equal(await evaluate(`(() => {
      document.body.classList.add('presenting')
      const hidden = getComputedStyle(document.querySelector('.code-copy-btn')).display === 'none'
      document.body.classList.remove('presenting')
      return hidden
    })()`), true)
  }

  // Option 拖到加粗文字末尾后直接替换。不能让选区只吞掉一侧的星号。
  await reset('a**bc**d\na**ef**g', 3)
  for (const [type, pos] of [['mousePressed', 3], ['mouseMoved', 14], ['mouseReleased', 14]]) {
    const [x, y] = await evaluate(`(() => {
      const rect = v.coordsAtPos(${pos})
      return [rect.left + 1, (rect.top + rect.bottom) / 2]
    })()`)
    await send('Input.dispatchMouseEvent', { type, x, y, modifiers: 1, button: 'left',
      buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 })
    await settle()
  }
  assert.deepEqual(await evaluate('[v.state.selection.main.from,v.state.selection.main.to]'), [3,5])
  await send('Input.insertText', { text: 'X' })
  await settle()
  assert.equal(await evaluate('v.state.doc.toString()'), 'a**X**d\na**ef**g')

  // 正式配置没有打开多光标。临时启用后，实际按键和输入都要作用到每个可见位置。
  await reset('a**bc**d\na[ef](url)g')
  await evaluate(`v.setState(v.state.constructor.create({
    doc: v.state.doc, extensions: [v.state.config.base, v.state.constructor.allowMultipleSelections.of(true)],
    selection: v.state.selection.constructor.create([1,10].map(p => v.state.selection.constructor.cursor(p)), 1)
  }));v.focus()`)
  await press('R')
  assert.deepEqual(await evaluate('[...v.state.selection.ranges.map(r => r.head), v.state.selection.mainIndex]'), [4,12,1])
  await send('Input.insertText', { text: 'X' })
  await settle()
  assert.equal(await evaluate('v.state.doc.toString()'), 'a**bXc**d\na[eXf](url)g')
  assert.deepEqual(failures, [])
}, system)
