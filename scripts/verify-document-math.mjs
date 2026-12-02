// 纯 Node 回归，渲染与菜单共用真实编辑器的语法树和扫描器。
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import katex from 'katex'

const root = fileURLToPath(new URL('..', import.meta.url))
const dir = mkdtempSync(join(tmpdir(), 'colamd-document-math-'))
try {
  const bundle = join(dir, 'math.mjs')
  await build({
    stdin: {
      contents: `
        export { createState, markdownParser } from './src/renderer/editor/state'
        export * from './src/renderer/editor/document-math'
        export { excludedRanges, frontmatterRange, scanMath } from './src/renderer/editor/math-scan'
        export { activeInlineFormats, toggleInlineFormat } from './src/renderer/editor/block-commands'
        export { ensureSyntaxTree, syntaxTree, syntaxTreeAvailable } from '@codemirror/language'
      `,
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true, platform: 'node', format: 'esm', outfile: bundle,
  })
  const {
    activeInlineFormats, toggleInlineFormat, createState, markdownParser, ensureSyntaxTree, syntaxTree, mathRangeAt, documentMath, mathInText,
    cachedDocumentMath, collectTableBounds, excludedRanges, frontmatterRange, scanDocumentMath, scanMath,
  } = await import(pathToFileURL(bundle))

  const crossTable = '$$\nx\n\n| $y$ | $q$ |\n| --- | --- |\n\nz\n$$\n\n| $a$ | $b$ |\n| --- | --- |'
  const state = createState(crossTable)
  const ranges = documentMath(state)
  assert.equal(ranges.length, 3)
  assert.equal(ranges[0].block, true)
  assert.equal(ranges[0].code, crossTable.slice(2, crossTable.indexOf('$$', 2)))
  assert.deepEqual(ranges.slice(1).map(range => range.code), ['a', 'b'])
  assert.ok(ranges.every((range, i) => !i || ranges[i - 1].to <= range.from))
  for (const code of ['y', 'q', 'z']) assert.equal(mathRangeAt(state, crossTable.indexOf(code)), ranges[0])

  // Markdown 可以在外层公式内部识别出表格、行内代码和围栏代码。
  // 定界符不会从这些节点里取，KaTeX 收到的正文保留各节点的原始字节。
  for (const body of [
    'x\n\n| x | y |\n| --- | --- |\n\nz',
    'x + `y`',
    'x\n\n```\ny\n```\n\nz',
  ]) {
    const source = '$$\n' + body + '\n$$'
    const math = documentMath(createState(source))
    assert.equal(math.length, 1)
    assert.equal(math[0].code, '\n' + body + '\n')
    assert.match(katex.renderToString(math[0].code, {
      displayMode: math[0].block, throwOnError: true, trust: false,
    }), /class="katex-display"/)
  }

  for (const [source, expected] of [
    [String.raw`$x\$y$`, []],
    [String.raw`$5 和 $6，然后 $x+1$`, ['x+1']],
    [String.raw`\( \(x+1\) + \(x_2\)`, ['x_2']],
    ['\\[x_1\n\n\\] \\[x_2\\]', ['x_2']],
    ['\\[1\n' + ' '.repeat(255) + '\n+ 2\\]', ['1\n' + ' '.repeat(255) + '\n+ 2']],
  ]) assert.deepEqual(scanMath(source).map(range => range.code), expected)

  const front = '---\ntitle: $hidden$\n---\n\n| $a | b$ | $ok$ |\n| --- | --- | --- |\n| `$code$` | $x\\|y$ | |'
  const frontState = createState(front)
  const tree = ensureSyntaxTree(frontState, front.length)
  assert.ok(tree)
  const bounds = collectTableBounds(tree, frontmatterRange(front))
  assert.equal(bounds.tables.length, 1)
  const rendered = cachedDocumentMath(frontState.doc, tree, () =>
    scanDocumentMath(front, excludedRanges(front, tree), bounds.tables, bounds.cells))
  assert.deepEqual(rendered.map(range => range.code), ['ok', 'x|y'])
  assert.deepEqual(rendered, mathInText(front, tree))
  assert.deepEqual(scanDocumentMath(front, excludedRanges(front, tree).reverse(),
    bounds.tables, [...bounds.cells].reverse()), rendered)
  assert.equal(documentMath(frontState), rendered)
  const selected = frontState.update({ selection: { anchor: front.indexOf('$ok$') } }).state
  assert.equal(documentMath(selected), rendered)
  const otherTree = markdownParser.parse(front)
  assert.notEqual(cachedDocumentMath(frontState.doc, otherTree), rendered)
  const modified = frontState.update({ changes: { from: front.indexOf('ok'), to: front.indexOf('ok') + 2, insert: 'new' } }).state
  assert.deepEqual(documentMath(modified).map(range => range.code), ['new', 'x|y'])

  const noMath = String.raw`路径 C:\notes 和普通文本` + '\n'
  const plainState = createState(noMath)
  const plainText = plainState.doc
  assert.deepEqual(documentMath(plainState), [])
  const withMath = plainState.update({ changes: { from: plainText.length, insert: String.raw`\(x_1\)` } }).state
  assert.equal(mathRangeAt(withMath, plainText.length)?.code, 'x_1')

  const pendingSource = '$first$\n\n' + 'plain paragraph.\n\n'.repeat(2000) + '```\n$code$\n```'
  const pending = createState(pendingSource)
  assert.ok(syntaxTree(pending).length < pendingSource.length)
  assert.ok(ensureSyntaxTree(pending, pendingSource.length, 5000))
  const complete = documentMath(pending)
  assert.deepEqual(complete.map(range => range.code), ['first'])
  const anotherSelection = pending.update({ selection: { anchor: 2 } }).state
  // 未发布语法树的旧 state 也必须直接命中完整结果。
  assert.ok(syntaxTree(pending).length < pendingSource.length)
  Object.defineProperty(pending.doc, 'toString', {
    configurable: true,
    value: () => { throw new Error('缓存命中时不应拼接全文') },
  })
  try {
    assert.equal(documentMath(pending), complete)
    assert.equal(documentMath(anotherSelection), complete)
  } finally {
    delete pending.doc.toString
  }

  // 固定一棵部分树复现超时，避免测试结果取决于机器能否在 20ms 内解析完。
  const source = 'normal $$literal\n\n' + 'ordinary paragraph.\n\n'.repeat(40500) + '```\n$$\n```'
  const partial = createState(source).update({ selection: { anchor: 0, head: 6 } }).state
  const prefix = syntaxTree(partial)
  assert.ok(prefix.length > 16 && prefix.length < source.lastIndexOf('$$'))
  assert.deepEqual(mathInText(source, prefix), [])
  assert.deepEqual(cachedDocumentMath(partial.doc, prefix, () => {
    assert.fail('渲染层的全文扫描不得传入部分树')
  }), [])
  assert.deepEqual(documentMath(partial), [])
  assert.equal(mathRangeAt(partial, 4), null)
  const bold = toggleInlineFormat(partial, 'bold')
  assert.ok(bold)
  assert.equal(partial.update(bold).state.sliceDoc(0, 10), '**normal**')
  assert.ok(ensureSyntaxTree(partial, source.length, 5000))
  assert.deepEqual(documentMath(partial), [])

  if (process.argv.includes('--bench')) {
    const prefixSamples = []
    for (let i = 0; i < 5; i++) {
      const state = createState(source)
      const tree = syntaxTree(state)
      const start = performance.now()
      assert.deepEqual(cachedDocumentMath(state.doc, tree), [])
      prefixSamples.push([performance.now() - start, tree.length])
    }
    prefixSamples.sort((a, b) => a[0] - b[0])
    console.log(`${source.length} 字节文档，部分树扫描中位数 ${prefixSamples[2][0].toFixed(3)} 毫秒（覆盖 ${prefixSamples[2][1]} 字节）`)
    const paragraph = '$x+1$ **bold** *italic* ~~strike~~ `code` '.repeat(20)
    const fixture = paragraph + '\n\n' + 'ordinary **markdown** paragraph for the formatter.\n\n'.repeat(6350)
    const selection = { anchor: 0, head: 700 }
    const samples = [[], [], [], []]
    for (let i = 0; i < 5; i++) {
      const state = createState(fixture).update({ selection }).state
      assert.ok(syntaxTree(state).length < fixture.length)
      const time = (state, sample) => {
        const start = performance.now()
        assert.deepEqual([...activeInlineFormats(state)], [])
        sample.push(performance.now() - start)
      }
      time(state, samples[0])
      time(state, samples[1])
      assert.ok(ensureSyntaxTree(state, fixture.length, 5000))
      const published = state.update().state
      time(published, samples[2])
      time(published, samples[3])
    }
    const medians = samples.map(sample => sample.sort((a, b) => a - b)[2].toFixed(3))
    console.log(`${fixture.length} 字节，格式状态查询首次／同状态再次／发布完整树后首次／发布后再次 ${medians.join(' / ')} 毫秒（中位数）`)
    const plain = 'ordinary markdown sentence no math here.\n\n'.repeat(80000)
    const times = []
    for (let i = 0; i < 5; i++) {
      const large = createState(plain)
      const start = performance.now()
      assert.equal(mathRangeAt(large, 42), null)
      times.push(performance.now() - start)
    }
    console.log(`${plain.length} 字节无公式文档，首次定位中位数 ${times.sort((a, b) => a - b)[2].toFixed(3)} 毫秒`)
    for (const count of [2000, 4000, 8000]) {
      for (const [label, source] of [
        ['未闭 \\(', '\\('.repeat(count)],
        ['美元金额', Array(count).fill('$5').join(' ')],
        ['无公式信号的 \\[', '\\['.repeat(count) + '\\]'],
      ]) {
        const times = []
        for (let i = 0; i < 7; i++) {
          const start = performance.now()
          assert.deepEqual(scanMath(source), [])
          times.push(performance.now() - start)
        }
        console.log(`${count} 个${label}，冷扫 ${times.sort((a, b) => a - b)[3].toFixed(3)} 毫秒`)
      }
    }
    for (const count of [12500, 25000]) {
      const cold = [], hit = []
      const source = '| h | h |\n| --- | --- |\n' + '| $x$ | `code` |\n'.repeat(count)
      for (let i = 0; i < 5; i++) {
        const large = createState(source)
        assert.ok(ensureSyntaxTree(large, source.length, 5000))
        const pos = source.lastIndexOf('$x$') + 1
        const start = performance.now()
        assert.equal(mathRangeAt(large, pos)?.code, 'x')
        const end = performance.now()
        assert.equal(mathRangeAt(large, pos)?.code, 'x')
        cold.push(end - start)
        hit.push(performance.now() - end)
      }
      const median = samples => samples.sort((a, b) => a - b)[2].toFixed(3)
      console.log(`${count} 行表格，首次定位 ${median(cold)} 毫秒，缓存命中 ${median(hit)} 毫秒`)
    }
  }
  console.log('文档公式扫描回归通过')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
