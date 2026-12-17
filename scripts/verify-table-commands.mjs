// 用真实编辑器状态校验结构命令、光标及撤销。
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const dir = mkdtempSync(join(tmpdir(), 'colamd-table-commands-'))
try {
  const bundle = join(dir, 'commands.mjs')
  await build({
    stdin: {
      contents: `
        export { createState, stateExtensions, markdownParser } from './src/renderer/editor/state'
        export { tableCommand, tableMenuState, tableMarkdown, tableCommandKeymap } from './src/renderer/editor/table-commands'
        export { tableEditing, readTable } from './src/renderer/editor/table-editing'
        export { livePreviewField } from './src/renderer/editor/live-preview'
        export { ensureSyntaxTree } from '@codemirror/language'
        export { EditorState, EditorSelection } from '@codemirror/state'
        export { keymap } from '@codemirror/view'
        export { undo, undoDepth, redo } from '@codemirror/commands'
      `,
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true, platform: 'node', format: 'esm', outfile: bundle,
  })
  const {
    createState, stateExtensions, tableCommand, tableMenuState, tableMarkdown, tableCommandKeymap,
    tableEditing, readTable, markdownParser, livePreviewField, EditorState, EditorSelection, keymap, undo, undoDepth, redo, ensureSyntaxTree,
  } = await import(pathToFileURL(bundle))
  const header = '| A | B | C |'
  const delimiter = '| :---- | :-----: | ------: |'
  const first = '| a1 | b1 | c1 |'
  const second = '| a2 | b2 | c2 |'
  const third = '| a3 | b3 | c3 |'
  const lines = [header, delimiter, first, second, third]
  const source = lines.join('\n')
  const at = (doc, start, end = start) => {
    const from = doc.indexOf(start), to = doc.indexOf(end)
    assert.ok(from >= 0 && to >= 0)
    return createState(doc).update({ selection: { anchor: from, head: end === start ? from : to + end.length } }).state
  }
  let passed = 0
  const check = (state, id, expected, cursor) => {
    const spec = tableCommand(state, id)
    assert.ok(spec, id)
    const next = state.update(spec).state
    assert.equal(next.doc.toString(), expected, id)
    if (cursor !== undefined) assert.equal(next.selection.main.head, cursor, id + ' 光标')
    assert.equal(undoDepth(next), undoDepth(state) + 1, id)
    const target = { state: next, dispatch: tr => { target.state = tr.state } }
    assert.ok(undo(target), id)
    assert.equal(target.state.doc.toString(), state.doc.toString(), id + ' 撤销')
    assert.ok(redo(target), id)
    assert.equal(target.state.doc.toString(), expected, id + ' 重做')
    passed++
    return next
  }
  const disabled = (state, ...ids) => {
    for (const id of ids) {
      assert.equal(tableMenuState(state).enabled[id], false, id)
      assert.equal(tableCommand(state, id), null, id)
      passed++
    }
  }
  for (const [column, label] of ['a2', 'b2', 'c2'].entries()) {
    for (const id of ['columnLeft', 'columnRight']) {
      const index = column + Number(id === 'columnRight')
      const expected = lines.map((line, row) => {
        const cells = line.split('|')
        cells.splice(index + 1, 0, row === 1 ? '---' : '  ')
        return cells.join('|')
      }).join('\n')
      const next = check(at(source, label), id, expected)
      assert.equal(tableMenuState(next).align, 'left')
    }
  }
  disabled(at(source, 'A'), 'rowAbove', 'deleteRows', 'moveRowUp', 'moveRowDown', 'moveColumnLeft')
  disabled(at(source, 'b1'), 'moveRowUp')
  disabled(at(source, 'c3'), 'moveRowDown', 'moveColumnRight')
  const empty = '|  |  |  |'
  const beforeBody = [header, delimiter, empty, first, second, third].join('\n')
  check(at(source, 'A'), 'rowBelow', beforeBody, beforeBody.indexOf(empty) + 3)
  check(at(source, 'b1'), 'rowAbove', beforeBody, beforeBody.indexOf(empty) + 3)
  check(at(source, 'a1', 'c2'), 'deleteRows', [header, delimiter, third].join('\n'))
  check(at(source, 'a1', 'c3'), 'deleteRows', [header, delimiter].join('\n'))
  check(at(source, 'a1', 'b1'), 'deleteColumns', '| C |\n| ------: |\n| c1 |\n| c2 |\n| c3 |')
  disabled(at(source, 'a1', 'c1'), 'deleteColumns')
  check(at(source, 'b2'), 'moveRowUp', [header, delimiter, second, first, third].join('\n'), source.indexOf('b1'))
  check(at(source, 'b1'), 'moveRowDown', [header, delimiter, second, first, third].join('\n'), source.indexOf('b2'))
  const moved = '| B | A | C |\n| :-----: | :---- | ------: |\n| b1 | a1 | c1 |\n| b2 | a2 | c2 |\n| b3 | a3 | c3 |'
  check(at(source, 'b2'), 'moveColumnLeft', moved, moved.indexOf('b2'))
  check(at(source, 'a2'), 'moveColumnRight', moved, moved.indexOf('a2'))
  check(at(source, 'a1', 'b1'), 'alignRight', source.replace(delimiter, '| ----: | -----: | ------: |'))
  check(at(source, 'b2'), 'alignLeft', source.replace(':-----:', ':-----'))
  check(at(source, 'c3'), 'alignCenter', source.replace('------:', ':------:'))
  for (const gap of ['\n', '\n\n']) {
    const doc = '前段' + gap + source + '\n\n后段\n'
    check(at(doc, 'b2'), 'deleteTable', '前段\n\n后段\n')
  }
  check(at(source, 'b2'), 'deleteTable', '')
  check(at(source + '\n\n后段', 'b2'), 'deleteTable', '后段')
  check(at('前段\n\n' + source + '\n', 'b2'), 'deleteTable', '前段\n')
  const quote = text => text.split('\n').map(line => '> ' + line).join('\n')
  check(at(quote(source), 'b1'), 'rowBelow', quote([header, delimiter, first, empty, second, third].join('\n')))
  check(at(quote(source), 'b2'), 'moveColumnLeft', quote(moved))
  const list = text => text.split('\n').map((line, i) => (i ? '  ' : '- ') + line).join('\n')
  check(at(list(source), 'b2'), 'moveRowUp', list([header, delimiter, second, first, third].join('\n')))
  check(at(list(source), 'A'), 'rowBelow', list(beforeBody))
  check(at(list(source) + '\n\n  列表项正文\n- 下一项', 'b2'), 'deleteTable', '-\n  列表项正文\n- 下一项')
  check(at('> 前段\n>\n' + quote(source) + '\n>\n> 后段', 'b2'), 'deleteTable', '> 前段\n>\n> 后段')
  check(at('前段\n' + source + '\n> 后段', 'b2'), 'deleteTable', '前段\n\n> 后段')
  check(at(source + '\n\n>\n\nAfter', 'b2'), 'deleteTable', '>\n\nAfter')
  check(at('>\n\n' + source, 'b2'), 'deleteTable', '>')
  check(at('Before\n\n' + source + '\n\n>\n\nAfter', 'b2'), 'deleteTable', 'Before\n\n>\n\nAfter')
  check(at(quote(source) + '\n>\n\n>\n\nAfter', 'b2'), 'deleteTable', '>\n\nAfter')
  check(at('> Before\n>\n' + quote(source) + '\n>\n> >\n>\n> After', 'b2'),
    'deleteTable', '> Before\n>\n> >\n>\n> After')
  check(at('> Before\n>\n' + quote(quote(source)) + '\n>\n> After', 'b2'),
    'deleteTable', '> Before\n>\n> After')
  check(at('- Before\n' + list(source) + '\n- After', 'b2'), 'deleteTable', '- Before\n- After')
  check(at('- Before\n\n' + source.split('\n').map(line => '  ' + line).join('\n') + '\n- After', 'b2'),
    'deleteTable', '- Before\n- After')
  check(at(quote(list(source) + '\n\n  列表项正文\n- 下一项'), 'b2'),
    'deleteTable', '> -\n>   列表项正文\n> - 下一项')
  const rich = '| A | B | C |\n| --- |:---: | ---:|\n| `x|y`\t | [link](https://example.com) | a\\|b |  '
  const richMoved = '| B | A | C |\n|:---: | --- | ---:|\n| [link](https://example.com) | `x|y`\t | a\\|b |  '
  check(at(rich, 'link'), 'moveColumnLeft', richMoved)
  assert.equal(tableMarkdown(at(quote(rich), 'link')), quote(rich))
  const short = '| A | B | C |\n|---|---|---|\n| x |\n| y | z |'
  check(at(short, 'B'), 'moveColumnLeft', '| B | A | C |\n|---|---|---|\n| | x |\n| z | y |')
  const uneven = 'A|B|C\n---|:---:|---:\na|b|c'
  check(at(uneven, 'B'), 'columnLeft', 'A|  |B|C\n---|---|:---:|---:\na|  |b|c')
  check(at(uneven, 'A', 'B'), 'deleteColumns', 'C|\n---:|\nc|')

  const blockEdge = 'A|# 标题|C\n---|---|---\na|b|c'
  check(at(blockEdge, '标题'), 'moveColumnLeft', '|# 标题|A|C\n---|---|---\nb|a|c')
  const surplus = source.replace('c2 |', 'c2 | 多余格 |')
  check(at(surplus, 'b2', '多余格'), 'alignLeft', surplus.replace(':-----:', ':-----').replace('------:', ':------'))
  const backticks = '| A | B |\n|---|---|\n| \\`literal | `unclosed |'
  check(at(backticks, 'unclosed'), 'moveColumnLeft', '| B | A |\n|---|---|\n| \\`unclosed | \\`literal |')

  const range = at(source, 'a1', 'b1')
  const menu = tableMenuState(range)
  assert.deepEqual([menu.selectedRows, menu.selectedColumns, menu.align], [1, 2, null])
  assert.equal(menu.enabled.deleteRows, true)
  assert.equal(menu.enabled.moveColumnLeft, false)
  assert.equal(tableMenuState(range, source.indexOf('c2')).selectedColumns, 1)
  const multiple = EditorState.create({
    doc: source,
    extensions: [stateExtensions(), EditorState.allowMultipleSelections.of(true)],
    selection: EditorSelection.create([EditorSelection.cursor(source.indexOf('a1')), EditorSelection.cursor(source.indexOf('b2'))], 1),
  })
  const multiMenu = tableMenuState(multiple)
  assert.deepEqual([multiMenu.selectedRows, multiMenu.selectedColumns, multiMenu.align], [2, 2, null])
  assert.equal(multiMenu.enabled.deleteColumns, true)
  assert.equal(multiMenu.enabled.moveRowUp, false)
  const aligned = check(multiple, 'alignCenter', source.replace(':---- ', ':----: '))
  assert.equal(tableMenuState(aligned).align, 'center')
  assert.equal(tableMenuState(at('正文', '正文')), null)
  assert.equal(tableMarkdown(at('正文', '正文')), null)
  assert.equal(tableMenuState(at(source + '\n\n正文', 'b2', '正文')), null)
  assert.equal(tableMenuState(at(source, '------:')).selectedRows, 1)
  assert.equal(tableMenuState(at(source, '------:')).align, 'right')

  const typed = at(source, 'b2')
  const edited = typed.update({ changes: { from: typed.selection.main.head, insert: '新' }, userEvent: 'input.type' }).state
  const changedSource = source.replace('b2', '新b2')
  check(edited, 'moveRowUp', changedSource.replace(first + '\n' + second.replace('b2', '新b2'), second.replace('b2', '新b2') + '\n' + first))
  const distant = '段落\n\n'.repeat(1700) + source
  check(at(distant, 'b2'), 'moveColumnLeft', '段落\n\n'.repeat(1700) + moved)
  const longTable = source + ('\n' + third).repeat(420)
  const longMoved = moved + ('\n| b3 | a3 | c3 |').repeat(420)
  check(at(longTable, 'B'), 'moveColumnLeft', longMoved)

  // 装上真实表格扩展后，事务过滤器仍保留命令的字节和选区。
  const live = at(source, 'b2')
  const integrated = EditorState.create({
    doc: source, selection: live.selection, extensions: [stateExtensions(), livePreviewField, tableEditing, tableCommandKeymap],
  })
  check(integrated, 'moveColumnLeft', moved, moved.indexOf('b2'))
  check(integrated, 'deleteColumns', '| A | C |\n| :---- | ------: |\n| a1 | c1 |\n| a2 | c2 |\n| a3 | c3 |')

  const parsed = (sourceState, pos) => {
    const text = sourceState.doc.toString()
    const state = EditorState.create({ doc: text })
    const tree = markdownParser.parse(text)
    let node = tree.resolveInner(pos, 1)
    while (node && node.name !== 'Table') node = node.parent
    assert.ok(node, '源码必须能重新解析为表格')
    const table = readTable(state, node)
    const rows = table.rows.map(row => {
      const values = row.cells.map(cell => state.sliceDoc(cell.start, cell.end))
      const last = row.cells.at(-1)
      if (!row.trailing && last.left > last.from && values.at(-1) === '') values.pop()
      while (values.length < table.align.length) values.push('')
      return values
    })
    return { rows, columns: table.align.length, align: table.align }
  }
  const format = (state, expected, cursor) => {
    const before = parsed(state, state.selection.main.head)
    assert.equal(tableMenuState(state).enabled.formatSource, true)
    const next = check(state, 'formatSource', expected, cursor)
    assert.deepEqual(parsed(next, next.selection.main.head), before, '重新解析后行数、列数、格内容和对齐一致')
    disabled(next, 'formatSource')
    return next
  }
  const plainTable = 'A|BB\n---|---\nx|last'
  const plainFormatted = '| A   | BB   |\n| --- | ---- |\n| x   | last |'
  format(at(plainTable, 'last'), plainFormatted)
  const wrappedTable = '前段  \n\n' + plainTable + '\n\n后段  \n'
  const wrappedFormatted = '前段  \n\n' + plainFormatted + '\n\n后段  \n'
  format(at(wrappedTable, 'last'), wrappedFormatted)
  format(at(quote(plainTable), 'last'), quote(plainFormatted))
  format(at(list(plainTable), 'last'), list(plainFormatted))
  format(at(list(quote(plainTable)), 'last'), list(quote(plainFormatted)))
  format(at('>A|BB\n> ---|---\n> x|last', 'last'), '> | A   | BB   |\n> | --- | ---- |\n> | x   | last |')
  const readOnly = EditorState.create({
    doc: plainTable, selection: at(plainTable, 'last').selection,
    extensions: [stateExtensions(), EditorState.readOnly.of(true)],
  })
  disabled(readOnly, 'formatSource')

  const unicodeTable = [
    'A|BB',
    '---|---',
    '中文|👨‍👩‍👧‍👦a',
    'かな|e\u0301\u200b',
    '한글|Ａ。',
    '中a|1️⃣',
    '𠀀|🇨🇳',
  ].join('\n')
  const unicodeFormatted = [
    '| A    | BB   |',
    '| ---- | ---- |',
    '| 中文 | 👨‍👩‍👧‍👦a  |',
    '| かな | e\u0301\u200b    |',
    '| 한글 | Ａ。 |',
    '| 中a  | 1️⃣   |',
    '| 𠀀   | 🇨🇳   |',
  ].join('\n')
  format(at(unicodeTable, '한글'), unicodeFormatted)
  const alignTable = 'L|C|R\n:---|:---:|---:\nx|cc|rr\n12345|1234567|123456'
  const alignFormatted = [
    '| L     |    C    |      R |',
    '| :---- | :-----: | -----: |',
    '| x     |   cc    |     rr |',
    '| 12345 | 1234567 | 123456 |',
  ].join('\n')
  format(at(alignTable, 'rr'), alignFormatted, alignFormatted.indexOf('rr'))
  const reverse = createState(alignTable).update({
    selection: { anchor: alignTable.indexOf('rr') + 1, head: alignTable.indexOf('cc') },
  }).state
  const reverseFormatted = format(reverse, alignFormatted)
  assert.equal(reverseFormatted.selection.main.anchor, alignFormatted.indexOf('rr') + 1)
  assert.equal(reverseFormatted.selection.main.head, alignFormatted.indexOf('cc'))

  const delimiterCaret = alignTable.indexOf(':---:') + 2
  const inDelimiter = createState(alignTable).update({ selection: { anchor: delimiterCaret } }).state
  format(inDelimiter, alignFormatted, alignFormatted.indexOf(':-----:') + 2)

  const markupTable = [
    'A|B|C|D', '---|---|---|---',
    String.raw`a\|b|`+'\x60x|y\x60|[a](<https://ex.test>)|<b>x</b>',
  ].join('\n')
  const markupFormatted = [
    '| A    | B     | C                      | D        |',
    '| ---- | ----- | ---------------------- | -------- |',
    String.raw`| a\|b | `+'\x60x|y\x60 | [a](<https://ex.test>) | <b>x</b> |',
  ].join('\n')
  format(at(markupTable, 'x|y'), markupFormatted)
  const raggedTable = '| A | B |\n| --- | --- |\n| x |  \n| y | z | extra | q |'
  const raggedFormatted = '| A   | B   |\n| --- | --- |\n| x   |     |\n| y   | z   | extra | q |'
  format(at(raggedTable, 'extra'), raggedFormatted, raggedFormatted.indexOf('extra'))
  const liveFormat = EditorState.create({
    doc: alignTable, selection: at(alignTable, 'rr').selection,
    extensions: [stateExtensions(), livePreviewField, tableEditing],
  })
  format(liveFormat, alignFormatted, alignFormatted.indexOf('rr'))
  const liveSurplus = EditorState.create({
    doc: raggedTable, selection: at(raggedTable, 'extra').selection,
    extensions: [stateExtensions(), livePreviewField, tableEditing],
  })
  format(liveSurplus, raggedFormatted, raggedFormatted.indexOf('extra'))
  format(edited, [
    '| A    |   B   |    C |',
    '| :--- | :---: | ---: |',
    '| a1   |  b1   |   c1 |',
    '| a2   | 新b2  |   c2 |',
    '| a3   |  b3   |   c3 |',
  ].join('\n'))
  format(multiple, [
    '| A    |   B   |    C |',
    '| :--- | :---: | ---: |',
    '| a1   |  b1   |   c1 |',
    '| a2   |  b2   |   c2 |',
    '| a3   |  b3   |   c3 |',
  ].join('\n'))

  const pipeColumns = line => {
    let column = 0
    const pipes = []
    for (const char of line) {
      if (char === '|') pipes.push(column)
      column += char === '\t' ? 2 - column % 2 : 1
    }
    return pipes
  }
  const unevenQuote = '> | A | B |\n> |---|---|\n > | x | y |'
  const alignedQuote = '>  | A   | B   |\n>  | --- | --- |\n > | x   | y   |'
  const quoted = format(at(unevenQuote, 'x'), alignedQuote)
  const quotePipes = quoted.doc.toString().split('\n').map(pipeColumns)
  assert.ok(quotePipes.every(pipes => pipes.join() === quotePipes[0].join()))

  const cannotPad = '> > | A | B |\n> > |---|---|\n   >    > | x | y |'
  const cannotPadState = at(cannotPad, 'A')
  assert.equal(parsed(cannotPadState, cannotPad.indexOf('A')).rows.length, 2)
  disabled(cannotPadState, 'formatSource')

  const tabTable = 'A|BB|C\n---|:---:|---:\naa\tb|g\tq|a\tz\nabcd|12345678|123456789'
  for (const tabSize of [4, 8]) {
    for (const wrap of [text => text, quote, list, text => '>\t' + text.replaceAll('\n', '\n>\t')]) {
      const doc = wrap(tabTable)
      const state = EditorState.create({
        doc, extensions: [stateExtensions(), EditorState.tabSize.of(tabSize)],
        selection: { anchor: doc.indexOf('aa\tb') + 2 },
      })
      const spec = tableCommand(state, 'formatSource')
      assert.ok(spec)
      const next = state.update(spec).state
      const output = next.doc.toString()
      const verified = format(state, output, output.indexOf('aa\tb') + 2)
      const pipes = output.split('\n').map(pipeColumns)
      assert.equal(pipes.length, 4)
      assert.equal(pipes[0].length, 4)
      for (const line of pipes) assert.deepEqual(line, pipes[0], '同一列的竖线对齐')
      assert.equal(verified.doc.toString().split('\t').length, doc.split('\t').length, '保留原有 Tab')
    }
  }
  const extraTable = 'A|B\n---|---\nx|y|one|z\nx|y|long\tvalue|zzz\nx|y|last'
  const extraState = at(extraTable, 'long')
  const extraOutput = extraState.update(tableCommand(extraState, 'formatSource')).state.doc.toString()
  format(extraState, extraOutput)
  const extraPipes = extraOutput.split('\n').map(pipeColumns)
  for (const line of extraPipes) assert.deepEqual(line, extraPipes[3].slice(0, line.length), '原有尾部格子也对齐')

  // 同机、同夹具和同采样方式，在拆分菜单检查和事务生成之前采集的基线。
  for (const [count, baselineMs] of [[5000, 15.72], [25000, 79.72], [75000, 238.99]]) {
    const largeTable = 'A|BB|N\n---|---|---\n' +
      Array.from({ length: count - 2 }, (_, index) => `abc|def|${index + 1000} |`).join('\n')
    const cold = Array.from({ length: 5 }, () => {
      const state = at(largeTable, 'abc')
      assert.ok(ensureSyntaxTree(state, state.doc.length, 2000))
      const start = performance.now()
      assert.equal(tableMenuState(state).enabled.formatSource, true)
      return performance.now() - start
    }).sort((a, b) => a - b)
    console.log(`${count} 行（${largeTable.length} 字符）菜单状态冷测中位数（语法树已就绪） ${baselineMs.toFixed(2)} → ${cold[2].toFixed(2)} ms`)
  }

  const key = (state, name, expected, handled) => {
    const bindings = state.facet(keymap).flat()
    const binding = bindings.find(binding => binding.key === name)
    const view = { state, dispatch(spec) { this.state = this.state.update(spec).state } }
    assert.equal(binding.run(view), handled)
    assert.equal(view.state.doc.toString(), expected)
    passed++
  }
  key(integrated, 'Alt-ArrowUp', [header, delimiter, second, first, third].join('\n'), true)
  const shortcutState = (doc, label) => EditorState.create({
    doc, selection: at(doc, label).selection, extensions: [stateExtensions(), tableCommandKeymap],
  })
  key(shortcutState(source, 'A'), 'Alt-ArrowDown', source, true)
  key(shortcutState('正文', '正文'), 'Alt-ArrowUp', '正文', false)
  console.log(`表格命令通过 ${passed} 组事务、禁用状态与快捷键检查，另包含菜单状态和复制断言。`)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
