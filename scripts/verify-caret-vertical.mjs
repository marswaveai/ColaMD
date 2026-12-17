// 离屏真窗口按上下键，同时核对源码偏移、编辑器几何和实际绘制的光标。
import assert from 'node:assert/strict'
import { withCaretEditor } from './caret-editor.mjs'

await withCaretEditor('caret-vertical', async ({ send, evaluate, reset, settle }) => {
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
  await send('Emulation.setDeviceMetricsOverride', { width: 430, height: 950, deviceScaleFactor: 1, mobile: false })
  for (const prefix of ['', '# ', '- ', '> ', '| ']) {
    const doc = prefix + '中文测试'.repeat(18) + (prefix === '| ' ? ' | b |\n| --- | --- |' : '')
    await trip(prefix + '窄窗折行', doc, prefix.length + 3, 1, [1, 1])
  }
  assert.deepEqual(failures, [])
})
