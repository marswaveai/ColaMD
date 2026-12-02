// 代码块自动缩进的纯 Node 回归：真实的 Markdown parser、语言包与撤销历史。
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import remarkParse from 'remark-parse'
import { unified } from 'unified'

const root = fileURLToPath(new URL('..', import.meta.url))
const dir = mkdtempSync(join(tmpdir(), 'colamd-code-indent-'))
let passed = 0
let failed = 0
async function check(name, test) {
  try {
    await test()
    passed++
  } catch (error) {
    failed++
    console.error(`FAIL ${name}`, error)
  }
}

try {
  const bundle = join(dir, 'indent.mjs')
  await build({
    stdin: {
      contents: `
        export { createState } from './src/renderer/editor/state'
        export * from './src/renderer/editor/code-indent'
        export { EditorSelection } from '@codemirror/state'
        export { ensureSyntaxTree } from '@codemirror/language'
        export { undo } from '@codemirror/commands'
      `,
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true, platform: 'node', format: 'esm', outfile: bundle,
  })
  const { createState, codeBlockAt, codeNodeAt, codeLines, loadLanguage, planIndent, planIndentForMenu, indentCodeBlock, EditorSelection, ensureSyntaxTree, undo } = await import(pathToFileURL(bundle))

  const stateOf = (doc, anchor, head = anchor) => {
    const state = createState(doc).update({ selection: EditorSelection.single(anchor, head) }).state
    ensureSyntaxTree(state, state.doc.length, 5000)
    return state
  }
  /** 光标放在 marker 处（marker 本身会被去掉），对光标所在的块执行自动缩进 */
  async function indent(source, { select } = {}) {
    const at = source.indexOf('¦')
    const doc = source.replace('¦', '')
    let state = select ? stateOf(doc, doc.indexOf(select[0]), doc.indexOf(select[1]) + select[1].length) : stateOf(doc, at)
    const target = codeBlockAt(state, state.selection.main.head)
    if (!target) return { target: null, doc, state }
    const support = await loadLanguage(target)
    assert.ok(support, '语言包应能加载')
    const plan = planIndent(state, target, support)
    const spec = indentCodeBlock(state, target, support)
    const next = spec ? state.update(spec).state : state
    return { target, plan, spec, doc, state, next, out: next.doc.toString() }
  }

  await check('JS 整块按两格缩进（块里没有缩进可参考时用两格）', async () => {
    const { out } = await indent('```js\nfunction f() {\nif (a) {¦\nreturn 1\n}\n}\n```')
    assert.equal(out, '```js\nfunction f() {\n  if (a) {\n    return 1\n  }\n}\n```')
  })

  for (const width of [1, 5]) {
    await check(`${width} 格缩进的整块与局部选区都置灰`, async () => {
      const space = ' '.repeat(width)
      const nested = space + space + 'run()'
      const doc = ['```js', 'function f() {', space + 'if (a) {', nested, space + '}', '}', '```'].join('\n')
      for (const select of [false, true]) {
        const at = doc.indexOf('run()')
        const state = stateOf(doc, at, select ? at + 5 : at)
        const target = codeBlockAt(state, at)
        const support = await loadLanguage(target)
        const plan = planIndentForMenu(state, target, support)
        assert.deepEqual(plan, { supported: true, changes: [] })
        assert.equal(indentCodeBlock(state, target, support, plan), null)
      }
    })
  }

  await check('沿用块里原有的四格风格', async () => {
    const { out } = await indent('```javascript\nfunction f() {\n    a()¦\n  if (b) {\nc()\n    }\n}\n```')
    assert.equal(out, '```javascript\nfunction f() {\n    a()\n    if (b) {\n        c()\n    }\n}\n```')
  })

  await check('长块按首中尾样本选择缩进，只修改选中的末行', async () => {
    const prefix = '```js\nif (a) {\n' + '  first()\n'.repeat(128) + '    later()\n'.repeat(200)
    const source = prefix + 'run()\n}\n```'
    const state = stateOf(source, prefix.length, prefix.length + 'run()'.length)
    const target = codeBlockAt(state, prefix.length)
    const support = await loadLanguage(target)
    const menu = planIndentForMenu(state, target, support)
    assert.deepEqual(menu, { supported: true, changes: null })
    const spec = indentCodeBlock(state, target, support, menu)
    assert.ok(spec)
    assert.equal(state.update(spec).state.doc.toString(), prefix + '    run()\n}\n```')
  })

  await check('沿用制表符风格', async () => {
    const { out } = await indent('```ts\nfunction f() {\n\tif (a) {¦\nb()\n}\n}\n```')
    assert.equal(out, '```ts\nfunction f() {\n\tif (a) {\n\t\tb()\n\t}\n}\n```')
  })

  await check('跳过开头的顶格注释和字面量，沿用块尾的制表符风格', async () => {
    const prefix = '```js\n' + '// 顶格注释\n'.repeat(128) + 'const s = `\n' + '        keep\n'.repeat(128) + '`\n'
    const source = prefix + 'function f() {\n\tif (a) {\nrun()\n}\n}\n```'
    const pos = source.indexOf('run()')
    const state = stateOf(source, pos)
    const target = codeBlockAt(state, pos)
    const support = await loadLanguage(target)
    const menu = planIndentForMenu(state, target, support)
    const spec = indentCodeBlock(state, target, support, menu)
    assert.ok(spec)
    assert.equal(state.update(spec).state.doc.toString(), prefix + 'function f() {\n\tif (a) {\n\t\trun()\n\t}\n}\n```')
  })

  await check('有选区时只缩进选中的行', async () => {
    const { out } = await indent('```js\nif (a) {\nb()\nc()\nd()\n}\n```', { select: ['c()', 'c()'] })
    assert.equal(out, '```js\nif (a) {\nb()\n  c()\nd()\n}\n```')
  })

  await check('选区停在下一行行首时，那一行不算', async () => {
    const doc = '```js\nif (a) {\nb()\nc()\n}\n```'
    const state = stateOf(doc, doc.indexOf('b()'), doc.indexOf('c()'))
    const target = codeBlockAt(state, state.selection.main.head)
    const support = await loadLanguage(target)
    assert.equal(state.update(indentCodeBlock(state, target, support)).state.doc.toString(), '```js\nif (a) {\n  b()\nc()\n}\n```')
  })

  await check('只选开围栏、闭围栏或正文前缀时置灰', async () => {
    const doc = '> ```js\n> if(a){\n> x()\n> }\n> ```'
    for (const [from, to] of [[2, 7], [doc.lastIndexOf('```'), doc.length], [doc.indexOf('> x'), doc.indexOf('x()')]]) {
      const state = stateOf(doc, to, from)
      const target = codeBlockAt(state, doc.indexOf('x()'))
      const support = await loadLanguage(target)
      assert.deepEqual(planIndentForMenu(state, target, support), { supported: true, changes: [] })
      assert.equal(indentCodeBlock(state, target, support), null)
    }
  })

  await check('跨行选区只包含换行和引用前缀时置灰', async () => {
    const doc = '> ```js\n> if (a) {\n> x()\n> y()\n> }\n> ```'
    const from = doc.indexOf('x()') + 3
    const to = doc.indexOf('y()')
    for (const [anchor, head] of [[from, to], [to, from]]) {
      const state = stateOf(doc, anchor, head)
      const target = codeBlockAt(state, head)
      const support = await loadLanguage(target)
      const plan = planIndentForMenu(state, target, support)
      assert.deepEqual(plan, { supported: true, changes: [] })
      assert.equal(indentCodeBlock(state, target, support, plan), null)
    }
  })

  await check('无闭围栏的正文不能被缩成闭围栏，菜单和提交都拒绝', async () => {
    const { target, state, spec } = await indent('```js\n    ¦```\n`')
    const support = await loadLanguage(target)
    assert.deepEqual(planIndentForMenu(state, target, support), { supported: true, changes: [] })
    assert.equal(spec, null)
    assert.equal(indentCodeBlock(state, target, support, { supported: true, changes: [{ from: 6, to: 10 }] }), null)
  })

  await check('引用后的 Tab 只占用一个容器列，正文与 CommonMark 一致', async () => {
    const doc = '>```js\n>\thello\n>```'
    const state = stateOf(doc, doc.indexOf('hello'))
    const expected = unified().use(remarkParse).parse(doc).children[0].children[0].value
    assert.equal(expected, '  hello')
    assert.equal(codeLines(state, codeNodeAt(state, doc.indexOf('hello')))[0].text, expected)
    const { out } = await indent(doc.replace('hello', '¦hello'))
    assert.equal(out, '>```js\n> hello\n>```')
  })

  await check('空行（含只有空白的行）、模板字符串和块注释里的行不动', async () => {
    const source = '```js\nfunction f() {¦\nconst s = `\n   keep\n`\n\n   \n/*\n      note\n*/\nreturn s\n}\n```'
    const { out } = await indent(source)
    assert.equal(out, '```js\nfunction f() {\n  const s = `\n   keep\n`\n\n   \n  /*\n      note\n*/\n  return s\n}\n```')
  })

  const fence = '```'
  const wrap = (language, body) => fence + language + '\n' + body + '\n' + fence

  for (const [language, name, open, statement, close] of [
    ['js', 'JavaScript', 'function f() {', 'return 1;', '}'],
    ['ts', 'TypeScript', 'function f(): number {', 'return 1;', '}'],
    ['jsx', 'JSX', 'function f() {', 'return <div />;', '}'],
    ['tsx', 'TSX', 'function f(): JSX.Element {', 'return <div />;', '}'],
    ['json', 'JSON', '{', '"key": 1', '}'],
    ['css', 'CSS', 'a {', 'color: red;', '}'],
    ['scss', 'SCSS', 'a {', '$color: red;', '}'],
    ['less', 'LESS', 'a {', '@color: red;', '}'],
    ['java', 'Java', 'class C {', 'int x;', '}'],
    ['c', 'C', 'int f(void) {', 'return 1;', '}'],
    ['cpp', 'C++', 'int f() {', 'return 1;', '}'],
    ['rust', 'Rust', 'fn f() {', 'let x = 1;', '}'],
    ['go', 'Go', 'func f() int {', 'return 1', '}'],
  ]) {
    await check(name + ' 基本缩进', async () => {
      const { target, out } = await indent(wrap(language, [open, '¦' + statement, close].join('\n')))
      assert.equal(target.language.name, name)
      assert.equal(out, wrap(language, [open, '  ' + statement, close].join('\n')))
    })
  }

  for (const [language, nodeName, open, literal, body, end, statement, close] of [
    ['java', 'TextBlock', 'class C {\n    void f() {', 'String s = """', '    keep', '""";', 'int x = 1;', '    }\n}'],
    ['js', 'TemplateString', 'function f() {', 'const s = `', '   keep', '`;', 'return s;', '}'],
    ['js', 'String', 'function f() {', 'const s = "a\\', '   keep\\', '";', 'return s;', '}'],
    ['cpp', 'RawString', 'int f() {', 'const char *s = R"tag(', '   keep', ')tag";', 'return 1;', '}'],
    ['rust', 'RawString', 'fn f() {', 'let s = r#"', '   keep', '"#;', 'let x = 1;', '}'],
    ['rust', 'String', 'fn f() {', 'let s = "a', '   keep', '";', 'let x = 1;', '}'],
    ['go', 'String', 'func f() {', 's := `', '   keep', '`', '_ = s', '}'],
    ['java', 'BlockComment', 'class C {', '/*', '   keep', '*/', 'int x;', '}'],
    ['css', 'Comment', 'a {', '/*', '   keep', '*/', 'color: red;', '}'],
    ['scss', 'Comment', 'a {', '/*', '   keep', '*/', '$color: red;', '}'],
    ['less', 'Comment', 'a {', '/*', '   keep', '*/', '@color: red;', '}'],
  ]) {
    await check(language + ' 的 ' + nodeName + ' 保留正文与收尾行', async () => {
      const source = [open, literal, body, end, statement, close].join('\n')
      const { target, out } = await indent(wrap(language, [open, '¦' + literal, body, end, statement, close].join('\n')))
      const support = await loadLanguage(target)
      const tree = support.language.parser.parse(source)
      for (const protectedLine of [body, end]) {
        const from = source.indexOf('\n' + protectedLine + '\n') + 1
        let node = tree.resolveInner(from, 1)
        while (node && node.name !== nodeName) node = node.parent
        assert.ok(node && node.from < from, '行首应在 ' + nodeName + ' 内')
        assert.ok(out.includes('\n' + protectedLine + '\n'), '自动缩进须保留字面量续行')
      }
      assert.ok(out.split('\n').some(line => line.startsWith('  ') && line.trimStart() === statement))
    })
  }

  for (const [name, doc, expected] of [
    ['开围栏的引用前导空格不从正文扣除', ' > ```js\n>  keep\n > ```', [' keep']],
    ['引用各行的前导空格不影响两列围栏缩进', '>   ```js\n >    keep\n>   ```', [' keep']],
    ['引用内列表从各行容器边界扣除围栏缩进', '> - 项\n >     ```js\n>      keep\n >     ```', [' keep']],
    ['列表标记后的制表符决定四列内容边界', '1.\t```js\n\t keep\n    ```', [' keep']],
    ['顶层围栏只扣两列，跨界制表符保留两列', '  ```js\n\tkeep\n  ```', ['  keep']],
  ]) {
    await check(name, () => {
      const pos = doc.indexOf('keep')
      const state = stateOf(doc, pos)
      assert.deepEqual(codeLines(state, codeNodeAt(state, pos)).map(line => line.text), expected)
      assert.deepEqual(codeBlockAt(state, pos).lines.map(line => line.text), expected)
    })
  }

  await check('引用里的代码块保留 > 前缀', async () => {
    const { out } = await indent('> ```js\n> if (a) {¦\n> b()\n> }\n> ```')
    assert.equal(out, '> ```js\n> if (a) {\n>   b()\n> }\n> ```')
  })

  await check('列表里的代码块保留列表缩进', async () => {
    const { out } = await indent('- 项\n\n  ```js\n  if (a) {¦\n  b()\n  }\n  ```\n- 下一项')
    assert.equal(out, '- 项\n\n  ```js\n  if (a) {\n    b()\n  }\n  ```\n- 下一项')
  })

  await check('列表标记同一行开始的代码块', async () => {
    const { out } = await indent('- ```js\n  if (a) {¦\n  b()\n  }\n  ```')
    assert.equal(out, '- ```js\n  if (a) {\n    b()\n  }\n  ```')
  })

  await check('列表标记后用制表符开始的围栏：续行四格缩进保留', async () => {
    const source = '1.\t```js\n    if (ok) {¦\n    run()\n    }\n    ```'
    const { out } = await indent(source)
    assert.equal(out, '1.\t```js\n    if (ok) {\n      run()\n    }\n    ```')
  })

  await check('顶层围栏自身缩进两格：代码按围栏缩进对齐', async () => {
    const { out } = await indent('  ```js\n  if (a) {¦\n  b()\n  }\n  ```')
    assert.equal(out, '  ```js\n  if (a) {\n    b()\n  }\n  ```')
  })

  await check('引用里的围栏缩进从正文扣除，缩进不足的行按围栏列补齐后写回', async () => {
    const { target, out } = await indent('>   \`\`\`js\n>   if (a) {¦\n> b()\n>   }\n>   \`\`\`')
    assert.deepEqual(target.lines.map(line => line.text), ['if (a) {', 'b()', '}'])
    assert.equal(out, '>   \`\`\`js\n>   if (a) {\n>     b()\n>   }\n>   \`\`\`')
  })

  await check('容器吃掉部分制表符，正文保留余列，写回保留容器缩进', async () => {
    const { target, out } = await indent('1. \`\`\`js\n\tif (a) {¦\n\tb()\n\t}\n   \`\`\`')
    assert.deepEqual(target.lines.map(line => line.text), [' if (a) {', ' b()', ' }'])
    assert.equal(out, '1. \`\`\`js\n   if (a) {\n     b()\n   }\n   \`\`\`')
  })

  await check('跨界制表符之前已有空格时，只补足缺少的容器列', async () => {
    const { target, out } = await indent('1. \`\`\`js\n \tconst a = 1¦\n   \`\`\`')
    assert.equal(target.lines[0].text, ' const a = 1')
    assert.equal(out, '1. \`\`\`js\n   const a = 1\n   \`\`\`')
  })

  await check('引用里带空行的代码块：正文按行取，空行不带 >', async () => {
    const doc = '> ```js\n> const a = 1\n>\n> const b = 2\n> ```'
    const state = stateOf(doc, doc.indexOf('const a'))
    const node = codeNodeAt(state, state.selection.main.head)
    assert.equal(codeLines(state, node).map(line => line.text).join('\n'), 'const a = 1\n\nconst b = 2')
  })

  await check('缩进式代码块的正文', async () => {
    const doc = '段落\n\n    code1\n      code2\n'
    const state = stateOf(doc, doc.indexOf('code1'))
    const node = codeNodeAt(state, state.selection.main.head)
    assert.equal(codeLines(state, node).map(line => line.text).join('\n'), 'code1\n  code2')
  })

  await check('20000 行引用代码块提取正文与菜单校验', async () => {
    const fence = '> \`\`\`'
    const body = '> if (a) {\n> b()\n> }\n'.repeat(6666) + '> a()\n> b()\n'
    const doc = fence + 'js\n' + body + fence
    const state = stateOf(doc, doc.indexOf('if'))
    const target = codeBlockAt(state, state.selection.main.head)
    const support = await loadLanguage(target)
    const started = performance.now()
    const lines = codeLines(state, target.node)
    const menuTarget = { ...target, lines }
    const plan = planIndentForMenu(state, menuTarget, support)
    const menuMs = performance.now() - started
    console.log(`20000 行正文提取与菜单规划 ${menuMs.toFixed(1)} 毫秒`)
    assert.equal(lines.length, 20000)
    assert.equal(lines[19999].text, 'b()')
    // 找到有效修改后，只推迟完整修改列表。
    assert.equal(plan.supported, true)
    assert.equal(plan.changes, null)
    const clicked = performance.now()
    const spec = indentCodeBlock(state, menuTarget, support, plan)
    console.log(`20000 行点击自动缩进 ${(performance.now() - clicked).toFixed(1)} 毫秒`)
    assert.ok(spec)
    const out = state.update(spec).state.doc.toString()
    assert.equal(out.split('\n').filter(line => line === '>   b()').length, 6666)
  })

  await check('20000 行已对齐与只选围栏均置灰，最后一行有改动则启用', async () => {
    const open = '> ```js\n'
    const body = '> if (a) {\n' + '>   x()\n'.repeat(19998) + '> }\n'
    const aligned = open + body + '> ```'
    const late = aligned.replace('> }', '>   }')
    for (const [label, doc, anchor, head, enabled] of [
      ['已对齐', aligned, open.length, open.length, false],
      ['只选围栏', late, 2, open.length, false],
      ['末行待改', late, open.length, open.length, true],
    ]) {
      const state = stateOf(doc, anchor, head)
      const target = codeBlockAt(state, open.length + 2)
      const support = await loadLanguage(target)
      const started = performance.now()
      const lines = codeLines(state, target.node)
      const menuTarget = { ...target, lines }
      const plan = planIndentForMenu(state, menuTarget, support)
      console.log(`20000 行${label}，正文提取与菜单规划 ${(performance.now() - started).toFixed(1)} 毫秒`)
      assert.equal(plan.supported, true)
      assert.equal(plan.changes === null || plan.changes.length > 0, enabled)
      const spec = indentCodeBlock(state, menuTarget, support, plan)
      assert.equal(!!spec, enabled)
      if (spec) assert.equal(state.update(spec).state.doc.toString(), aligned)
    }
  })

  await check('跨菜单复用同一围栏和选区的规划，选区与文档改变时重新判断', async () => {
    const doc = '> ```js\n> if (ok) {\n' + '>   x()\n'.repeat(19998) + '>   }\n> ```'
    const pos = doc.indexOf('x()')
    const state = stateOf(doc, pos)
    const start = performance.now()
    const first = codeBlockAt(state, pos)
    const support = await loadLanguage(first)
    const plan = planIndentForMenu(state, first, support)
    const firstMs = performance.now() - start
    const moved = state.update({ selection: EditorSelection.cursor(pos + 1) }).state
    const reopened = performance.now()
    const second = codeBlockAt(moved, pos + 1)
    assert.equal(second.lines, first.lines)
    assert.equal(planIndentForMenu(moved, second, support), plan)
    console.log(`20000 行实际菜单路径，首次 ${firstMs.toFixed(1)} 毫秒，再次 ${(performance.now() - reopened).toFixed(3)} 毫秒`)
    assert.deepEqual(plan, { supported: true, changes: null })
    const selected = moved.update({ selection: EditorSelection.range(pos, pos + 2) }).state
    assert.deepEqual(planIndentForMenu(selected, second, support), { supported: true, changes: [] })
    const changed = moved.update({ changes: { from: doc.lastIndexOf('   }'), to: doc.lastIndexOf('   }') + 2 } }).state
    ensureSyntaxTree(changed, changed.doc.length, 5000)
    const third = codeBlockAt(changed, pos)
    assert.notEqual(third.lines, first.lines)
    assert.deepEqual(planIndentForMenu(changed, third, support), { supported: true, changes: [] })
  })

  await check('长块末尾的潜在闭围栏会使整项置灰', async () => {
    const doc = '```js\n' + 'if (a) {\nx()\n}\n'.repeat(1000) + '    ```\n`'
    const state = stateOf(doc, doc.indexOf('x()'))
    const target = codeBlockAt(state, state.selection.main.head)
    const support = await loadLanguage(target)
    const menu = planIndentForMenu(state, target, support)
    assert.deepEqual(menu, { supported: true, changes: [] })
    assert.equal(indentCodeBlock(state, target, support), null)
  })

  await check('紧跟引用标记的正文写回时仍有完整的代码缩进', async () => {
    const { out } = await indent('> ```js\n>if (a) {\n>¦x()\n>}\n> ```')
    assert.equal(out, '> ```js\n>if (a) {\n>   x()\n>}\n> ```')
    const at = out.indexOf('x()')
    assert.equal((await indent(out.slice(0, at) + '¦' + out.slice(at))).spec, null)
  })

  await check('代码块外的字节不变，围栏行不变', async () => {
    const before = '前文  \n\n```css\na {¦\ncolor: red;\n}\n```\n\n后文\t'
    const { out } = await indent(before)
    assert.equal(out, '前文  \n\n```css\na {\n  color: red;\n}\n```\n\n后文\t')
  })

  await check('一步撤销回到原文', async () => {
    const { next, doc } = await indent('```js\nif (a) {¦\nb()\n}\n```')
    let state = next
    undo({ state, dispatch: (tr) => { state = tr.state } })
    assert.equal(state.doc.toString(), doc)
  })

  await check('幂等：缩进已对时不改、菜单项置灰', async () => {
    const { plan, spec } = await indent('```js\nif (a) {¦\n  b()\n}\n```')
    assert.equal(spec, null)
    assert.equal(plan.changes.length, 0)
    assert.equal(plan.supported, true)
  })

  await check('第二次执行结果不变', async () => {
    const first = await indent('```rust\nfn main() {\nlet x = 1;¦\nif x > 0 {\nprintln!("{}", x);\n}\n}\n```')
    const at = first.out.indexOf('let x')
    const again = await indent(first.out.slice(0, at) + '¦' + first.out.slice(at))
    assert.equal(again.spec, null)
    assert.equal(first.out, '```rust\nfn main() {\n  let x = 1;\n  if x > 0 {\n    println!("{}", x);\n  }\n}\n```')
  })

  for (const [label, body, firstRow, lastRow, expected] of [
    ['局部混合缩进', [
      'function f() {', '        a();', '  if (a) {', '  b();', '    c();', '        }', '        e();', '}',
    ], 4, 5, ['          c();', '  }']],
    ['局部选中父行，选区外的子行也参与推断', [
      'function f() {', '    a()', 'if (a) {', '        b()', '        c()', '    }', '}',
    ], 2, 2],
    ['局部保留制表符', [
      'function f() {', '\ta()', '  if (a) {', '\t\tb()', '\tc()', '\t}', '}',
    ], 4, 4],
    ['整块混合缩进', [
      'function f() {', '    a()', '  if (a) {', '        b()', '  }', '      c()', '}',
    ]],
    ['选中整块正文', [
      'function f() {', '\ta()', '\tif (a) {', 'b()', '}', '}',
    ], 0, 5],
  ]) {
    await check(`自动缩进连续执行保持字节：${label}`, async () => {
      const doc = '```js\n' + body.join('\n') + '\n```'
      const first = firstRow === undefined ? 2 : firstRow + 2
      const last = lastRow === undefined ? first : lastRow + 2
      const makeState = (source) => {
        const raw = createState(source)
        const from = raw.doc.line(first).from
        const to = firstRow === undefined ? from : raw.doc.line(last).to
        return stateOf(source, from, to)
      }
      let state = makeState(doc)
      let target = codeBlockAt(state, state.selection.main.head)
      const support = await loadLanguage(target)
      const spec = indentCodeBlock(state, target, support, planIndentForMenu(state, target, support))
      assert.ok(spec)
      const updated = state.update(spec).state
      if (expected) assert.deepEqual(expected.map((_, i) => updated.doc.line(first + i).text), expected)
      const mappedTarget = codeBlockAt(updated, updated.selection.main.head)
      assert.equal(indentCodeBlock(updated, mappedTarget, support), null)
      // 重开同一个选区也应置灰，避免依赖上一次事务的状态。
      state = makeState(updated.doc.toString())
      target = codeBlockAt(state, state.selection.main.head)
      const plan = planIndentForMenu(state, target, support)
      assert.deepEqual(plan, { supported: true, changes: [] })
      assert.equal(indentCodeBlock(state, target, support, plan), null)
    })
  }

  await check('JSON', async () => {
    const { out } = await indent('```json\n{\n"a": [¦\n1,\n2\n]\n}\n```')
    assert.equal(out, '```json\n{\n  "a": [\n    1,\n    2\n  ]\n}\n```')
  })

  await check('没闭合的围栏也能缩进到文末', async () => {
    const { out } = await indent('```js\nif (a) {¦\nb()\n}')
    assert.equal(out, '```js\nif (a) {\n  b()\n}')
  })

  await check('语言标注大小写和别名都认', async () => {
    const { target } = await indent('```TypeScript\nconst a = 1¦\n```')
    assert.equal(target.language.name, 'TypeScript')
    const { target: alias } = await indent('```c++\nint a;¦\n```')
    assert.equal(alias.language.name, 'C++')
  })

  for (const [name, source] of [
    ['没标语言', '```\nif (a) {¦\nb()\n}\n```'],
    ['语言不认识', '```nonsense\nif (a) {¦\n```'],
    ['Scala 3 缩进有语义', '```scala\nobject Demo:¦\n  def f =\n    val x = 1\n    x\n```'],
    ['Kotlin', '```kotlin\nfun f() {¦\nprintln(1)\n}\n```'],
    ['Shell', '```shell\nif true; then¦\n  echo a\nfi\n```'],
    ['Diff', '```diff\n+ a¦\n- b\n```'],
    ['Python 缩进有语义', '```python\ndef f():¦\n    return 1\n```'],
    ['YAML 缩进有语义', '```yaml\na:¦\n  b: 1\n```'],
    ['缩进式代码块没有语言', '    code¦\n'],
    ['不在代码块里', '正文¦'],
  ]) {
    await check(`不提供：${name}`, async () => {
      const { target } = await indent(source)
      assert.equal(target, null)
    })
  }

  for (const [marker, body] of [
    ['jsonnet', '{\n  config: @"a\n    b",\n}'],
    ['json5', "{\n  config: 'a" + '\\' + "\n    b',\n}"],
    ['javascript-extra', 'function f() {\nconst value = `a\n    b`\n}'],
    ['typescript-example', 'function f() {\nreturn 1\n}'],
    ['css.template', 'a {\ncolor: red\n}'],
  ]) {
    await check(`不把 ${marker} 交给其他语法缩进`, () => {
      const doc = wrap(marker, body)
      const pos = doc.indexOf(body)
      const state = stateOf(doc, pos)
      assert.ok(codeNodeAt(state, pos))
      assert.equal(codeBlockAt(state, pos), null)
    })
  }

  await check('已支持标记的语法错误令菜单与命令一同拒绝', async () => {
    const source = wrap('json', "{\n  config: 'a" + '\\' + "\n    b',\n}")
    const state = stateOf(source, source.indexOf('config'))
    const target = codeBlockAt(state, state.selection.main.head)
    assert.ok(target)
    const support = await loadLanguage(target)
    assert.ok(support)
    const plan = planIndentForMenu(state, target, support)
    assert.deepEqual(plan, { supported: false, changes: [] })
    assert.equal(indentCodeBlock(state, target, support, plan), null)
    assert.equal(indentCodeBlock(state, target, support), null)
  })

  await check('空代码块不提供', async () => {
    const doc = '```js\n```'
    assert.equal(codeBlockAt(stateOf(doc, 3), 3), null)
  })
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log(`代码块自动缩进：${passed} 通过，${failed} 失败`)
if (failed) process.exitCode = 1
