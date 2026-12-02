// 纯 Node 命令回归，使用实际编辑器 parser、事务过滤器与历史记录。
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = fileURLToPath(new URL('..', import.meta.url))
const dir = mkdtempSync(join(tmpdir(), 'colamd-block-commands-'))
let passed = 0
let failed = 0
function check(name, test) {
  try {
    test()
    passed++
  } catch (error) {
    failed++
    console.error(`FAIL ${name}`, error)
  }
}

try {
  const bundle = join(dir, 'commands.mjs')
  await build({
    stdin: {
      contents: `
        export { createState, markdownParser } from './src/renderer/editor/state'
        export * from './src/renderer/editor/block-commands'
        export { runFormatCommand } from './src/renderer/editor/format-commands'
        export { EditorSelection } from '@codemirror/state'
        export { undo } from '@codemirror/commands'
        export { ensureSyntaxTree } from '@codemirror/language'
        export { markdownImageUrl } from './src/shared/image-url'
      `,
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true, platform: 'node', format: 'esm', outfile: bundle,
  })
  const {
    createState, markdownParser, EditorSelection, undo, convertBlocks, currentBlockType, canConvertBlocks, blockConversionMenuState, inlineFormatMenuState,
    insertBlock, insertImage, canInsertImage, markdownImageUrl, ensureSyntaxTree, wrapLinkSpec, linkCommandState, toggleInlineFormat, canFormatInline, activeInlineFormats, runFormatCommand, linkAt, editLinkSelection, unlink,
  } = await import(pathToFileURL(bundle))
  const selected = (doc, anchor = 0, head = anchor) => createState(doc).update({
    selection: EditorSelection.single(anchor, head),
  }).state
  const text = state => state.doc.toString()
  const apply = (state, spec) => {
    assert.ok(spec)
    return state.update(spec).state
  }
  const convert = (source, target, anchor = 0, head = source.length) => text(
    apply(selected(source, anchor, head), convertBlocks(selected(source, anchor, head), target)),
  )
  const convertCases = [
    ['段内光标转换整段标题', '前段\n\n正文\n\n后段', 'h4', '前段\n\n#### 正文\n\n后段', 5, 5],
    ['标题改级保留原有空格和闭合标记', '###  标题 ###', 'h2', '##  标题 ###'],
    ['标题转正文', '### 标题', 'paragraph', '标题'],
    ['多个块转标题', '甲\n\n###### 乙\n\n丙', 'h2', '## 甲\n\n## 乙\n\n## 丙'],
    ['选区结束于下一块起点', '甲\n\n乙', 'h2', '## 甲\n\n乙', 0, 3],
    ['三段转紧凑无序列表', '甲\n\n\n乙\n\n丙', 'bulletList', '- 甲\n- 乙\n- 丙'],
    ['三段转紧凑有序列表', '甲\n\n乙\n\n丙', 'orderedList', '1. 甲\n2. 乙\n3. 丙'],
    ['三段转紧凑任务列表', '甲\n\n乙\n\n丙', 'taskList', '- [ ] 甲\n- [ ] 乙\n- [ ] 丙'],
    ['嵌套有序转无序保留缩进', '1. 甲\n   1. 子\n   2. 子二\n2. 乙', 'bulletList', '- 甲\n   - 子\n   - 子二\n- 乙'],
    ['原有缩进足够则保持列位置', '- 甲\n   - 子\n- 乙', 'orderedList', '1. 甲\n   1. 子\n2. 乙'],
    ['嵌套无序转有序保留层级', '- 甲\n  - 子\n  - 子二\n- 乙', 'orderedList', '1. 甲\n   1. 子\n   2. 子二\n2. 乙'],
    ['只转父项时没选中的子项跟着右移、保持嵌套', '- 甲\n  - 子\n  - 子二\n- 乙', 'orderedList', '1. 甲\n   - 子\n   - 子二\n- 乙', 0, 3],
    ['只转父项时没选中的续行段落跟着右移', '- 甲\n\n  续段\n- 乙', 'orderedList', '1. 甲\n\n   续段\n- 乙', 0, 3],
    ['任务转有序移除任务框', '- [x] 甲\n- [ ] 乙', 'orderedList', '1. 甲\n2. 乙'],
    ['列表切换回独立正文', '- 甲\n- 乙', 'bulletList', '甲\n\n乙'],
    ['选中列表中间一项时两侧仍是原列表', '- 甲\n- 乙\n- 丙', 'bulletList', '- 甲\n\n乙\n\n- 丙', 6, 6],
    ['列表转标题', '- 甲\n- 乙', 'h1', '# 甲\n# 乙'],
    ['引用包括选区空行', '甲\n软换行\n\n乙', 'quote', '> 甲\n> 软换行\n> \n> 乙'],
    ['引用转正文', '> 甲\n> 续行', 'paragraph', '甲\n续行'],
    ['移除最内层引用', '> > 甲\n> > 乙', 'quote', '> 甲\n> 乙'],
    ['代码围栏保留源码', '甲 `乙`  \n丙', 'codeBlock', '```\n甲 `乙`  \n丙\n```'],
  ]
  for (const [label, source, target, expected, anchor, head] of convertCases) {
    check(label, () => assert.equal(convert(source, target, anchor, head), expected))
  }
  check('同类型、混合类型及标题再次转换', () => {
    const heading = selected('## 甲')
    assert.equal(currentBlockType(heading), 'h2')
    assert.equal(convertBlocks(heading, 'h2'), null)
    assert.equal(currentBlockType(selected('## 甲\n\n乙', 0, 7)), null)
    assert.equal(currentBlockType(selected('> - [x] 甲', 9)), 'taskList')
  })
  check('跨分隔线转换整段，两侧分别转换且菜单没有勾选', () => {
    const source = 'aaa 段落\n\n---\n\nbbb 段落'
    const input = selected(source, 0, source.length)
    const menu = blockConversionMenuState(input)
    assert.equal(menu.current, null)
    assert.equal(currentBlockType(selected(source, source.indexOf('---') + 1)), 'paragraph')
    for (const [target, expected] of [
      ['h1', '# aaa 段落\n\n---\n\n# bbb 段落'],
      ['quote', '> aaa 段落\n\n---\n\n> bbb 段落'],
      ['bulletList', '- aaa 段落\n\n---\n\n- bbb 段落'],
      ['orderedList', '1. aaa 段落\n\n---\n\n1. bbb 段落'],
      ['taskList', '- [ ] aaa 段落\n\n---\n\n- [ ] bbb 段落'],
      ['codeBlock', '```\naaa 段落\n```\n\n---\n\n```\nbbb 段落\n```'],
    ]) {
      assert.equal(menu.enabled(target), true)
      assert.equal(text(apply(input, convertBlocks(input, target))), expected)
      assert.match(markdownParser.parse(expected).toString(), /HorizontalRule/)
    }
    assert.equal(convertBlocks(input, 'paragraph'), null)
    const plain = convert('# aaa 段落\n---\n## bbb 段落', 'paragraph')
    assert.equal(plain, 'aaa 段落\n\n---\nbbb 段落')
    assert.match(markdownParser.parse(plain).toString(), /HorizontalRule/)
  })
  check('跨代码块、表格或块公式时转换项全置灰，命令不改原文', () => {
    const targets = ['paragraph', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'quote', 'bulletList', 'orderedList', 'taskList', 'codeBlock']
    for (const block of ['```js\nlet x\n```', '| a | b |\n| --- | --- |\n| c | d |', '$$\nx+y\n$$']) {
      const source = 'aaa 段落\n\n' + block
      const input = selected(source, 0, source.length)
      const menu = blockConversionMenuState(input)
      assert.equal(menu.current, null)
      assert.equal(canConvertBlocks(input), false)
      for (const target of targets) {
        assert.equal(menu.enabled(target), false, target)
        assert.equal(convertBlocks(input, target), null, target)
      }
      assert.equal(text(input), source)
    }
    const fence = selected('```js\nlet x\n```', 8)
    const menu = blockConversionMenuState(fence)
    assert.equal(menu.current, 'codeBlock')
    assert.deepEqual(targets.filter(menu.enabled), ['paragraph'])
    assert.equal(text(apply(fence, convertBlocks(fence, 'paragraph'))), 'let x')
  })
  check('撤销一次恢复转换前的字节和文档状态', () => {
    const input = selected('甲\n\n乙', 0, 4)
    const after = apply(input, convertBlocks(input, 'taskList'))
    let restored
    assert.equal(undo({ state: after, dispatch: transaction => { restored = transaction.state } }), true)
    assert.equal(text(restored), text(input))
  })
  check('转换中间一项时不重排邻居', () => {
    const source = '3. 甲\n4. 乙\n5. 丙'
    assert.equal(convert(source, 'bulletList', 8, 8), '3. 甲\n- 乙\n5. 丙')
  })
  const templates = [
    ['table', ['|   |   |   |', '| --- | --- | --- |', '|   |   |   |'], 0, 2],
    ['codeBlock', ['```', '', '```'], 1, 0],
    ['mathBlock', ['$$', '', '$$'], 1, 0],
    ['mermaid', ['```mermaid', '', '```'], 1, 0],
    ['hr', ['---', '', ''], 2, 0],
  ]
  for (const [id, lines, row, column] of templates) {
    for (const [container, prefix, continuation, separator] of [
      ['正文', '', '', ''], ['引用', '> ', '> ', '>'], ['列表', '- ', '  ', ''],
    ]) {
      const paragraph = `${prefix}甲乙丙\n${continuation}续行`
      const inserted = lines.map(line => continuation + line)
      for (const [where, offset] of [['段首', 0], ['段中', 1], ['段尾', paragraph.length - prefix.length]]) {
        check(`${id} 在${container}${where}插入且光标准确`, () => {
          const input = selected(paragraph, prefix.length + offset)
          const output = apply(input, insertBlock(input, id))
          const leading = paragraph + '\n' + separator + '\n'
          assert.equal(text(output), leading + inserted.join('\n'))
          assert.equal(output.selection.main.head, leading.length + inserted.slice(0, row).join('\n').length
            + (row ? 1 : 0) + continuation.length + column)
        })
      }
    }
    check(`${id} 替换空段落`, () => {
      const input = selected('前段\n\n后段', 3)
      assert.equal(text(apply(input, insertBlock(input, id))), '前段\n\n' + lines.join('\n') + (id === 'hr' ? '\n' : '\n\n') + '后段')
    })
  }
  check('引用和列表之外的后续段落保持原文', () => {
    for (const [source, expected] of [
      ['> 甲\n>\n> 乙', '> 甲\n>\n> ![](a.png)\n>\n> 乙'],
      ['- 甲\n- 乙', '- 甲\n\n  ![](a.png)\n\n- 乙'],
      ['- \n- 乙', '- ![](a.png)\n\n- 乙'],
    ['  - ', '  - ![](a.png)'],
    ['- > 甲', '- > 甲\n  >\n  > ![](a.png)'],
    ]) {
      const input = selected(source, Math.min(source.length, Math.max(2, source.indexOf('甲'))))
      assert.equal(text(apply(input, insertImage(input, 'a.png'))), expected)
    }
  })
  check('插入空表头生成三列表格', () => {
    const input = selected('')
    const output = apply(input, insertBlock(input, 'table'))
    const table = markdownParser.parse(text(output)).topNode.getChild('Table')
    assert.equal(table.getChild('TableHeader').getChildren('TableDelimiter').length, 4)
    assert.equal(table.getChild('TableRow').getChildren('TableDelimiter').length, 4)
  })
  check('图片文本与路径安全编码', () => {
    const input = selected('甲乙', 1)
    assert.equal(text(apply(input, insertImage(input, 'a%20b%281%29.png', '甲[乙]'))),
      '甲乙\n\n![甲\\[乙\\]](a%20b%281%29.png)')
  })
  for (const source of ['甲乙丙', '> 甲乙丙', '- 甲乙丙', '']) {
    for (const offset of new Set([0, 1, 3].map(n => Math.min(source.length, n + (/^[>-]/.test(source) ? 2 : 0))))) {
      check(`脚注保留段落 ${JSON.stringify(source)} ${offset}`, () => {
        const input = selected(source, offset)
        const output = apply(input, insertBlock(input, 'footnote'))
        assert.equal(text(output), source.slice(0, offset) + '[^1]' + source.slice(offset) + '\n\n[^1]: ')
        assert.equal(output.selection.main.head, output.doc.length)
      })
    }
  }
  check('脚注引用占用末尾空行时给定义补足段间空行', () => {
    const input = selected('甲\n\n', 2)
    assert.equal(text(apply(input, insertBlock(input, 'footnote'))), '甲\n[^1]\n\n[^1]: ')
  })
  check('脚注使用最小空号并放光标在定义处', () => {
    const input = selected('甲[^1]乙[^3]\n\n[^1]: 已使用\n', 1)
    const output = apply(input, insertBlock(input, 'footnote'))
    assert.equal(text(output), '甲[^2][^1]乙[^3]\n\n[^1]: 已使用\n\n[^2]: ')
    assert.equal(output.selection.main.head, output.doc.length)
  })
  for (const [format, input, expected, plain] of [
    ['bold', '**粗体** 普通', '**粗体 普通**', '粗体 普通'],
    ['italic', '*斜体* 普通', '*斜体 普通*', '斜体 普通'],
    ['strikethrough', '~~删除~~ 普通', '~~删除 普通~~', '删除 普通'],
    ['inlineCode', '`代码` 普通', '`代码 普通`', '代码 普通'],
    ['italic', '**粗体**', '***粗体***', '**粗体**'],
    ['bold', '*斜体*', '***斜体***', '*斜体*'],
  ]) {
    check(`${format} 统一格式后再取消 ${input}`, () => {
      const state = selected(input, input.length, 0)
      assert.equal(activeInlineFormats(state).has(format), false)
      const wrapped = apply(state, toggleInlineFormat(state, format))
      assert.equal(text(wrapped), expected)
      assert.equal(activeInlineFormats(wrapped).has(format), true)
      assert.equal(text(apply(wrapped, toggleInlineFormat(wrapped, format))), plain)
      assert.ok(wrapped.selection.main.anchor > wrapped.selection.main.head)
    })
  }
  check('表格格子里的文字可以加粗、再取消，表格结构不变', () => {
    const raw = '| 名称 | 说明 |\n| --- | --- |\n| 苹果 | 红色的 |\n'
    const from = raw.indexOf('红色')
    const input = selected(raw, from, from + 2)
    const bold = apply(input, toggleInlineFormat(input, 'bold'))
    assert.equal(text(bold), raw.replace('红色', '**红色**'))
    assert.equal(text(apply(bold, toggleInlineFormat(bold, 'bold'))), raw)
  })
  check('选区跨两个格子时不加格式', () => {
    const raw = '| 名称 | 说明 |\n| --- | --- |\n| 苹果 | 红色的 |\n'
    const from = raw.indexOf('苹果')
    const input = selected(raw, from, raw.indexOf('红色') + 1)
    assert.equal(toggleInlineFormat(input, 'bold'), null)
  })
  check('部分选中已有标记时合并成一对，保留原文', () => {
    for (const [format, raw, from, expected] of [
      ['bold', '**abc** def', 3, '**abc def**'],
      ['italic', '*abc* def', 2, '*abc def*'],
      ['strikethrough', '~~abc~~ def', 3, '~~abc def~~'],
      ['inlineCode', '`abc` def', 2, '`abc def`'],
    ]) {
      const input = selected(raw, from, raw.length)
      const output = apply(input, toggleInlineFormat(input, format))
      assert.equal(text(output), expected)
      assert.equal(activeInlineFormats(output).has(format), true)
    }
  })
  check('多个段落各用独立的格式标记，再执行一次一并取消', () => {
    const input = selected('甲\n\n乙', 0, 4)
    const output = apply(input, toggleInlineFormat(input, 'bold'))
    assert.equal(text(output), '**甲**\n\n**乙**')
    assert.equal(text(apply(output, toggleInlineFormat(output, 'bold'))), text(input))
  })
  check('行内格式与勾选跳过跨块选区中的代码、表格、块公式和属性区', () => {
    const frontmatter = '---\ntitle: "**原样**"\n---'
    const table = '| **标题** | b |\n| --- | --- |\n| c | d |'
    const math = '$$\nx**y**z\n$$'
    const code = '```js\nlet x\n```'
    for (const [id, mark] of [['bold', '**'], ['italic', '*'], ['strikethrough', '~~'], ['inlineCode', '`']]) {
      for (const [before, after] of [
        ['aaa 段落\n\n', '\n\n' + code],
        ['aaa 段落\n\n', '\n\n' + table],
        ['aaa 段落\n\n', '\n\n' + math],
        [frontmatter + '\n\n', ''],
        [frontmatter + '\n\naaa 段落\n\n' + table + '\n\n', '\n' + math + '\nccc 段落'],
      ]) {
        const source = before + 'bbb 段落' + after
        const expected = (before.includes('aaa 段落') ? before.replace('aaa 段落', mark + 'aaa 段落' + mark) : before)
          + mark + 'bbb 段落' + mark + after.replace('ccc 段落', mark + 'ccc 段落' + mark)
        const input = selected(source, source.length, 0)
        assert.deepEqual(inlineFormatMenuState(input).find(item => item.id === id), { id, checked: false, enabled: true })
        const output = apply(input, toggleInlineFormat(input, id))
        assert.equal(text(output), expected, id)
        assert.ok(output.selection.main.anchor > output.selection.main.head)
        assert.equal(activeInlineFormats(output).has(id), true, id)
        assert.deepEqual(inlineFormatMenuState(output).find(item => item.id === id), { id, checked: true, enabled: true })
        assert.equal(text(apply(output, toggleInlineFormat(output, id))), source, id)
      }
    }
    for (const source of [table, math, frontmatter]) {
      const input = selected(source, 0, source.length)
      assert.ok(inlineFormatMenuState(input).every(item => !item.enabled && !item.checked))
      assert.deepEqual([...activeInlineFormats(input)], [])
    }
  })
  check('菜单栏命令共享列表转换', () => {
    const input = selected('甲\n\n乙', 0, 4)
    let output
    runFormatCommand({ state: input, hasFocus: true, dispatch: spec => { output = apply(input, spec) }, focus() {} }, 'orderedList')
    assert.equal(text(output), '1. 甲\n2. 乙')
  })
  for (const [source, label, url] of [
    ['前 [**甲**](<a(b)> "标题") 后', '**甲**', 'a(b)'],
    ['<https://example.com>', 'https://example.com', 'https://example.com'],
    ['[甲]()', '甲', ''],
  ]) {
    check(`识别、编辑及取消链接 ${source}`, () => {
      const input = selected(source)
      const info = linkAt(input, source.indexOf(label))
      assert.ok(info)
      assert.equal(info.url, url)
      const { from, to } = apply(input, editLinkSelection(info)).selection.main
      assert.equal(input.sliceDoc(from, to), url)
      assert.equal(text(apply(input, unlink(input, info))), source.slice(0, info.from) + label + source.slice(info.to))
    })
  }
  check('图片、引用式链接和代码字面量不当作行内链接', () => {
    for (const source of ['![甲](a.png)', '[甲][id]\n\n[id]: x', '`[甲](url)`']) {
      assert.equal(linkAt(selected(source), source.indexOf('甲')), null)
    }
  })
  for (const [source, cursor] of [
    ['| A | B |\n| --- | --- |\n| 甲 | 乙 |', '甲'],
    ['$$\n甲\n$$', '甲'],
    ['> $$\n> 甲\n> $$', '甲'],
    ['<div>\n甲\n</div>', '甲'],
    ['---\nname: 甲\n---\n\n乙', '甲'],
  ]) {
    check(`保护块 ${source.split('\n')[0]}`, () => {
      const pos = source.indexOf(cursor)
      const input = selected(source, pos, pos + 1)
      assert.equal(currentBlockType(input), null)
      assert.equal(canConvertBlocks(input), false)
      assert.equal(convertBlocks(input, 'h1'), null)
      assert.equal(insertBlock(input, 'table'), null)
      // 表格格子里的文字可以加格式（单独测），其余受保护的块不行
      if (!source.startsWith('|')) assert.equal(toggleInlineFormat(input, 'bold'), null)
      assert.equal(insertImage(input, 'a.png'), null)
      assert.equal(canInsertImage(input), false)
    })
  }

  // 没闭合的围栏延伸到文末：插在它「后面」其实还在代码里，所以不插、菜单置灰
  for (const id of ['table', 'codeBlock', 'hr']) {
    check(`没闭合的围栏里不插入 ${id}`, () => {
      const source = '前文\n\n```js\nconst a = 1\n'
      const input = selected(source, source.indexOf('const') + 2)
      assert.equal(insertBlock(input, id), null)
      assert.equal(canInsertImage(input), false)
    })
  }
  check('未闭合围栏从文档偏移 0 开始时禁止插入', () => {
    const input = selected('```js\nconst a = 1', 0)
    assert.equal(insertBlock(input, 'table'), null)
    assert.equal(canInsertImage(input), false)
    assert.equal(insertImage(input, 'a.png'), null)
  })
  check('脚注定义落入文末未闭合围栏时禁止整条命令', () => {
    for (const ending of ['', '\n', '\n\n']) {
      const input = selected('前文\n\n```js\nconst a = 1' + ending, 2)
      assert.equal(insertBlock(input, 'footnote'), null)
      assert.ok(insertBlock(input, 'table'))
    }
    assert.ok(insertBlock(selected('前文\n\n```js\nconst a = 1\n```', 2), 'footnote'))
  })
  check('缩进式代码和混合选区禁止转换（围栏代码块只能转回正文，见下）', () => {
    const fenced = '```js\nconst x=1\n```'
    const mixed = '正文\n\n' + fenced
    for (const input of [selected('    const x=1', 6), selected(mixed, 0, mixed.length)]) {
      assert.equal(canConvertBlocks(input), false)
      assert.equal(convertBlocks(input, 'h1'), null)
      assert.equal(convertBlocks(input, 'paragraph'), null)
    }
  })
  check('闭合的围栏后照常插入', () => {
    const source = '```js\nconst a = 1\n```'
    const input = selected(source, source.indexOf('const') + 2)
    assert.equal(text(apply(input, insertBlock(input, 'hr'))), '```js\nconst a = 1\n```\n\n---\n\n')
  })

  // 脚注引用不写进链接地址、行内代码：挪到整个结构后面
  for (const [name, source, at, expected] of [
    ['链接地址中间', '看 [link](https://example.test) 这里', 'examp', '看 [link](https://example.test)[^1] 这里\n\n[^1]: '],
    ['链接文字中间', '看 [link](https://example.test) 这里', 'li', '看 [link](https://example.test)[^1] 这里\n\n[^1]: '],
    ['行内代码中间', '用 `a|b` 写', 'a|', '用 `a|b`[^1] 写\n\n[^1]: '],
    ['普通正文', '正文内容', '正文', '正文[^1]内容\n\n[^1]: '],
  ]) {
    check(`脚注引用位置：${name}`, () => {
      const input = selected(source, source.indexOf(at) + at.length)
      assert.equal(text(apply(input, insertBlock(input, 'footnote'))), expected)
    })
  }

  // 图片地址在主进程定好、编码一次（shared/image-url.ts），命令原样写入
  check('图片地址原样写入', () => {
    const input = selected('段落', 1)
    assert.equal(text(apply(input, insertImage(input, 'img/a%23b.png'))), '段落\n\n![](img/a%23b.png)')
  })
  const { posix, win32 } = await import('node:path')
  const imageUrls = [
    ['相对路径分段编码 # ? % 空格括号', ['/d/img/a#b?c%d e(1).png', '/d/doc.md', posix], 'img/a%23b%3Fc%25d%20e%281%29.png'],
    ['上级目录', ['/d/pic.png', '/d/sub/doc.md', posix], '../pic.png'],
    ['未保存的文档写绝对路径', ['/Users/x/a b.png', null, posix], '/Users/x/a%20b.png'],
    ['Windows 同盘相对', ['C:\\docs\\img\\a b.png', 'C:\\docs\\a.md', win32], 'img/a%20b.png'],
    ['Windows 跨盘写 file 地址', ['D:\\photos\\pic one.png', 'C:\\docs\\a.md', win32], 'file:///D:/photos/pic%20one.png'],
    ['Windows 未保存写 file 地址', ['D:\\photos\\a#1.png', null, win32], 'file:///D:/photos/a%231.png'],
    ['文件名里的冒号不被当成协议', ['/d/http:plot.png', '/d/doc.md', posix], 'http%3Aplot.png'],
    ['文件名里的反斜杠不被当成目录', ['/d/a\\b.png', '/d/doc.md', posix], 'a%5Cb.png'],
    ['Windows 网络共享',['\\\\server\\share\\a.png', 'C:\\docs\\a.md', win32], 'file://server/share/a.png'],
  ]
  for (const [name, [picked, doc, api], expected] of imageUrls) {
    check(`图片地址：${name}`, () => {
      const url = markdownImageUrl(picked, doc, api)
      assert.equal(url, expected)
      // 按文档地址解析回来仍是 file: 地址（跨盘时不能被当成 d: 协议）
      const base = doc ? (api === win32 ? 'file:///' + doc.replaceAll('\\', '/') : 'file://' + doc) : 'file:///'
      assert.equal(new URL(url, base).protocol, 'file:')
    })
  }

  // 行内结构边界：脚注不写进公式，行内格式不切进公式、链接地址、行内代码
  const footnoteCases = [
    ['公式中间', 'before $x+1$ after', 'before $x', 'before $x+1$[^1] after\n\n[^1]: '],
    // 块公式整块受保护：插脚注置灰，不往公式里写
    ['块公式里', '$$\nx+1\n\ny\n$$\n', 'x+', null],
    ['链接文字里的公式', '[a $x$ b](u) c', '[a $', '[a $x$ b](u)[^1] c\n\n[^1]: '],
  ]
  for (const [name, source, at, expected] of footnoteCases) {
    check(`脚注插入点避开结构：${name}`, () => {
      const input = selected(source, source.indexOf(at) + at.length)
      if (expected === null) assert.equal(insertBlock(input, 'footnote'), null)
      else assert.equal(text(apply(input, insertBlock(input, 'footnote'))), expected)
    })
  }
  const formatCases = [
    ['链接地址里加粗', '[x](https://example.com)', 'example', 'bold', null],
    ['公式里加粗', 'a $x+1$ b', 'x', 'bold', null],
    ['公式里加链接', 'a $x+1$ b', 'x', 'link', null],
    ['行内代码里加粗', 'a `code` b', 'od', 'bold', null],
    ['自动链接里斜体', 'see <https://a.test/x> ok', 'a.test', 'italic', null],
    ['链接文字可以加粗', '[hello](u)', 'hello', 'bold', '[**hello**](u)'],
    ['整个公式可以加粗', 'a $x$ b', '$x$', 'bold', 'a **$x$** b'],
    ['行内代码里点行内代码是去掉', 'a `code` b', 'code', 'inlineCode', 'a code b'],
    ['恰好选中整个链接地址', '[label](https://abc.test)', 'https://abc.test', 'bold', null],
    // 选区切进链接的 `](`：扩到整条链接再加粗（不拆开链接语法）
    ['跨过链接的 ](', '[label](https://abc.test)', '](https://abc.test)', 'bold', '**[label](https://abc.test)**'],
    ['从斜体开头记号起选：扩到整个斜体再加删除线', 'hello *world* bye', '*wo', 'strikethrough', 'hello ~~*world*~~ bye'],
    ['恰好选中整个链接地址加链接', '[label](https://abc.test)', 'https://abc.test', 'link', null],
    ['链接文字里再加链接', '[hello world](u)', 'world', 'link', null],
    ['整个链接可以加粗', 'a [l](u) b', '[l](u)', 'bold', 'a **[l](u)** b'],
    ['格内取消行内代码会露出竖线', '| a | b |\n| --- | --- |\n| `a|b` | c |', 'a|b', 'inlineCode', null],
    ['加粗整个公式不改写公式里的 **', 'a $x**y**z$ b', '$x**y**z$', 'bold', 'a **$x**y**z$** b'],
    ['链接包住已有链接', 'pre [x](https://a.test)', 'pre [x](https://a.test)', 'link', null],
    ['链接跨段落', 'one\n\ntwo', 'one\n\ntwo', 'link', null],
    ['格内普通加粗照常','| a | b |\n| --- | --- |\n| xy | c |', 'xy', 'bold', '| a | b |\n| --- | --- |\n| **xy** | c |'],
  ]
  for (const [name, source, part, format, expected] of formatCases) {
    check(`行内格式边界：${name}`, () => {
      const from = source.indexOf(part)
      const input = selected(source, from, from + part.length)
      if (format === 'link') {
        assert.equal(wrapLinkSpec(input, 'https://x.test'), null)
        return
      }
      const spec = toggleInlineFormat(input, format)
      if (expected === null) assert.equal(spec, null)
      else assert.equal(text(apply(input, spec)), expected)
    })
  }

  check('网址里有括号时写成 <…>，解析出的目标完整', () => {
    const input = selected('see text', 4, 8)
    const out = text(apply(input, wrapLinkSpec(input, 'https://b.test/a)b')))
    assert.equal(out, 'see [text](<https://b.test/a)b>)')
    const link = linkAt(createState(out), 6)
    assert.equal(link.url, 'https://b.test/a)b')
  })
  check('文件名里的 & 编码', () => {
    assert.equal(markdownImageUrl('/d/a&amp;.png', '/d/doc.md', posix), 'a%26amp;.png')
  })

  // 第七轮：行内命令不改块结构、不改公式、勾选和执行一致
  check('跨公式边界的加粗不改写公式', () => {
    const source = '$x**y$ z**'
    const input = selected(source, 0, source.length)
    const spec = toggleInlineFormat(input, 'bold')
    if (spec) assert.ok(text(apply(input, spec)).includes('$x**y$'), text(apply(input, spec)))
  })
  check('移除表头首格的链接会让表头变成标题：不做', () => {
    const source = '[# Heading](https://example.com) | B\n--- | ---\nX | Y'
    const input = selected(source, 3)
    const link = linkAt(input, 3)
    assert.ok(link)
    assert.equal(unlink(input, link), null)
  })
  check('把列表项整行包成链接会让它退出列表：不做', () => {
    const source = '1. label\n2. after'
    const input = selected(source, 0, 8)
    assert.equal(wrapLinkSpec(input, 'https://a.test'), null)
  })
  check('列表项文字加链接不重排编号', () => {
    const source = '1. label\n2. after'
    const input = selected(source, 3, 8)
    assert.equal(text(apply(input, wrapLinkSpec(input, 'https://a.test'))), '1. [label](https://a.test)\n2. after')
  })
  check('选中两条链接：「链接」不打勾也不可点', () => {
    const source = '[a](https://a.test) [b](https://b.test)'
    const state = linkCommandState(selected(source, 0, source.length))
    assert.equal(state.checked, false)
    assert.equal(state.enabled, false)
  })
  check('选中一条链接的文字：「链接」打勾，可移除', () => {
    const source = 'x [abc](https://a.test) y'
    const from = source.indexOf('abc')
    const state = linkCommandState(selected(source, from, from + 3))
    assert.deepEqual(state, { checked: true, enabled: true })
  })

  // 第八轮
  check('行首有空格的表格行：去掉格内反引号会拆格，不做', () => {
    const source = '| a | b |\n| --- | --- |\n | `a|b` | last |'
    const from = source.indexOf('a|b')
    assert.equal(toggleInlineFormat(selected(source, from, from + 3), 'inlineCode'), null)
  })
  check('列表里移除 [# 标题](url) 会变成标题：不做', () => {
    const source = '- [# Heading](https://u.test)'
    const input = selected(source, 5)
    const link = linkAt(input, 5)
    assert.ok(link)
    assert.equal(unlink(input, link), null)
  })
  check('移除链接不改公式正文', () => {
    const source = '[pre $x+1](https://u.test) +2$ tail'
    const input = selected(source, 2)
    const link = linkAt(input, 2)
    if (link) assert.equal(unlink(input, link), null)
  })
  check('横跨公式的加粗里面，公式外的斜体照常认', () => {
    const source = '$a **x$ outside *it* end**'
    const from = source.indexOf('it*')
    const input = selected(source, from, from + 2)
    assert.equal(text(apply(input, toggleInlineFormat(input, 'italic'))), '$a **x$ outside it end**')
  })
  for (const [name, url] of [['字符实体样的网址', 'https://example.com/?q=&amp;'], ['反斜杠', 'https://e.test/a\\*b'], ['括号', 'https://e.test/x(a)']]) {
    check(`建链接保留原网址：${name}`, () => {
      const input = selected('Label', 0, 5)
      const out = text(apply(input, wrapLinkSpec(input, url)))
      assert.equal(linkAt(createState(out), 2).url, url, out)
    })
  }
  check('表格格内建链接：网址里的 | 转义，格子数不变', () => {
    const source = '| a | b |\n| --- | --- |\n| Label | c |'
    const from = source.indexOf('Label')
    const input = selected(source, from, from + 5)
    const spec = wrapLinkSpec(input, 'https://example.com/?q=a|b')
    assert.ok(spec)
    const out = text(apply(input, spec))
    assert.ok(out.includes('(https://example.com/?q=a\\|b)'), out)
  })

  // 第九轮
  for (const [name, source, at, expected] of [
    ['列表序号中间', '12. text', 1, '12. [^1]text\n\n[^1]: '],
    ['标题井号后', '# Heading', 1, '# [^1]Heading\n\n[^1]: '],
    ['引用号前', '> quote', 0, '> [^1]quote\n\n[^1]: '],
  ]) {
    check(`脚注引用挪出行首块标记：${name}`, () => {
      const input = selected(source, at)
      assert.equal(text(apply(input, insertBlock(input, 'footnote'))), expected)
    })
  }
  check('引用里没闭合的围栏不挡文末定义', () => {
    const source = 'x\n\n> ~~~\n> code'
    assert.ok(insertBlock(selected(source, 1), 'footnote'))
  })
  for (const [name, url] of [['末尾反斜杠', 'https://example.test/a\\'], ['尖括号', 'https://example.test/<a>']]) {
    check(`建链接保留原网址：${name}`, () => {
      const input = selected('Label', 0, 5)
      const spec = wrapLinkSpec(input, url)
      assert.ok(spec)
      const out = text(apply(input, spec))
      assert.equal(linkAt(createState(out), 2).url, url, out)
    })
  }
  check('选区在链接网址里：「链接」打勾可移除', () => {
    const source = '[text](https://example.test)'
    const from = source.indexOf('example')
    assert.deepEqual(linkCommandState(selected(source, from, from + 4)), { checked: true, enabled: true })
  })

  // 第十轮
  {
    const source = '前文 $$x\n\ny\n\nz$$ 后文'
    const y = source.indexOf('y')
    check('跨行公式中间的行不能转成标题', () => {
      assert.equal(convertBlocks(selected(source, y), 'h1'), null)
      assert.equal(canConvertBlocks(selected(source, y)), false)
    })
    check('跨行公式中间不能插入表格', () => {
      assert.equal(insertBlock(selected(source, y), 'table'), null)
    })
    check('跨行公式前面的文字照样能加粗', () => {
      const input = selected(source, 0, 2)
      assert.equal(text(apply(input, toggleInlineFormat(input, 'bold'))).slice(0, 7), '**前文** ')
    })
  }
  for (const [name, source, at, expected] of [
    ['转义中间', 'a \\*', 3, 'a \\*[^1]\n\n[^1]: '],
    ['字符实体中间', 'a &amp; b', 4, 'a &amp;[^1] b\n\n[^1]: '],
  ]) {
    check(`脚注引用不拆开${name}`, () => {
      const input = selected(source, at)
      assert.equal(text(apply(input, insertBlock(input, 'footnote'))), expected)
    })
  }
  check('选区一头切进转义：不加粗', () => {
    assert.equal(toggleInlineFormat(selected('a \\*b', 3, 5), 'bold'), null)
  })
  check('长选区判断块转换不逐行扫全部公式', () => {
    const source = 'paragraph\n\n'.repeat(16000) + '$$x$$\n\n'.repeat(16000)
    const input = selected(source, 0, source.indexOf('$$') - 2)
    // 编辑器后台会把树解析完；这里直接补完，只量菜单判断本身
    assert.ok(ensureSyntaxTree(input, source.length, 10000))
    canConvertBlocks(input)
    const start = performance.now()
    assert.equal(canConvertBlocks(input), true)
    const elapsed = performance.now() - start
    assert.ok(elapsed < 300, `${elapsed.toFixed(0)}ms`)
  })

  // 没收尾的 HTML 块：定义写在它前面，换个渲染器也不会被吞掉
  for (const [name, source, expected] of [
    ['注释前有空行', 'a\n\n<!-- c\n\nb', 'a[^1]\n\n[^1]: \n\n<!-- c\n\nb'],
    ['注释紧挨着段落', 'a\n<!-- c', 'a[^1]\n\n[^1]: \n\n<!-- c'],
    ['textarea', 'x\n\n<textarea>\nbody\n\n', 'x[^1]\n\n[^1]: \n\n<textarea>\nbody\n\n'],
  ]) {
    check(`没收尾的 HTML 块前写脚注定义：${name}`, () => {
      const input = selected(source, 1)
      const spec = insertBlock(input, 'footnote')
      const out = apply(input, spec)
      assert.equal(text(out), expected)
      assert.equal(out.selection.main.head, expected.indexOf('[^1]: ') + 6)
    })
  }
  check('收尾的注释不影响：定义照常在文末', () => {
    const input = selected('a\n\n<!-- c -->\n\nb', 1)
    assert.equal(text(apply(input, insertBlock(input, 'footnote'))), 'a[^1]\n\n<!-- c -->\n\nb\n\n[^1]: ')
  })
  check('光标在没收尾的注释后面：置灰', () => {
    const source = 'a\n\n<!-- c\n\nb'
    assert.equal(insertBlock(selected(source, source.length), 'footnote'), null)
  })

  // 代码块转回正文
  for (const [name, source, at, expected] of [
    ['前后有空行', 'a\n\n```js\nlet x\n```\n\nb', 'let', 'a\n\nlet x\n\nb'],
    ['紧挨着文字', 'a\n```\ncode\n```\nb', 'code', 'a\n\ncode\n\nb'],
    ['引用里', '> ```\n> code\n> ```', 'code', '> code'],
    ['没闭合', '```\ncode', 'code', 'code'],
    ['空代码块', 'a\n\n```\n```', '```', 'a\n\n'],
  ]) {
    check(`代码块转回正文：${name}`, () => {
      const input = selected(source, source.indexOf(at) + 1)
      assert.equal(canConvertBlocks(input), true)
      assert.equal(text(apply(input, convertBlocks(input, 'paragraph'))), expected)
    })
  }
  check('代码块里转标题：不做', () => {
    const source = '```\ncode\n```'
    assert.equal(convertBlocks(selected(source, 5), 'h1'), null)
  })
  check('选区跨出代码块：仍不能转换', () => {
    const source = 'a\n\n```\ncode\n```'
    assert.equal(canConvertBlocks(selected(source, 0, 8)), false)
  })
  check('编辑链接：选中网址并露出这一条链接', () => {
    const source = '[text](https://example.test)'
    const spec = editLinkSelection(linkAt(createState(source), 2))
    assert.deepEqual([spec.selection.anchor, spec.selection.head], [7, source.length - 1])
    assert.ok(spec.effects)
  })

  check('表格格子里的链接认得出来（选中文字再点链接是取消）', () => {
    const source = '| a | b |\n| --- | --- |\n| [label](https://x.test) | c |'
    const from = source.indexOf('label')
    const link = linkAt(selected(source, from, from + 5), from)
    assert.ok(link)
    assert.equal(link.url, 'https://x.test')
  })

  console.log(`${passed} passed, ${failed} failed`)
  if (failed) process.exitCode = 1
} finally {
  rmSync(dir, { recursive: true, force: true })
}
