// 在 Node 中运行真实 CodeMirror 状态与产品逻辑，不含 DOM、布局、绘制和文件 I/O。
// 从仓库根目录执行 node scripts/benchmark-editor.mjs。前后版本请使用同一份脚本。
import { buildSync } from 'esbuild'
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'

const bundle = buildSync({
  stdin: { resolveDir: process.cwd(), contents: `
    export { EditorState, StateEffect } from '@codemirror/state'
    export { syntaxTree, ensureSyntaxTree } from '@codemirror/language'
    export { stateExtensions } from './src/renderer/editor/state'
    export { scanMath } from './src/renderer/editor/math-scan'
    export { tablePipes } from './src/shared/markdown-tables'
    export { livePreviewField, decorationsRefreshEffect } from './src/renderer/editor/live-preview'
    export { paragraphLayout, hiddenRangeAt } from './src/renderer/editor/paragraph-layout'
    export { SearchPanel } from './src/renderer/editor/search-panel'
    export { searchHighlightField } from './src/renderer/editor/search-highlight'
    export { findTextMatches, tableEditing } from './src/renderer/editor/table-editing'
  ` },
  bundle: true, write: false, format: 'cjs', platform: 'node', packages: 'external',
})
const mod = {}
new Function('module', 'require', bundle.outputFiles[0].text)(mod, name => name.endsWith('.css') ? {} : createRequire(import.meta.url)(name))
const { EditorState, StateEffect, syntaxTree, ensureSyntaxTree, stateExtensions, scanMath, tablePipes,
  livePreviewField, decorationsRefreshEffect, paragraphLayout, hiddenRangeAt, SearchPanel,
  searchHighlightField, findTextMatches, tableEditing } = mod.exports

function measure(name, fn, repeat = 1) {
  const run = () => {
    const start = performance.now()
    for (let i = 0; i < repeat; i++) fn(i)
    return (performance.now() - start) / repeat
  }
  run()
  run()
  const samples = Array.from({ length: 9 }, run)
  const median = [...samples].sort((a, b) => a - b)[4]
  console.log(JSON.stringify({ name, median, repeat, samples }))
}

function parsed(doc, extensions) {
  let state = EditorState.create({ doc, extensions: stateExtensions() })
  assert(ensureSyntaxTree(state, doc.length, 10000))
  state = state.update({ effects: StateEffect.appendConfig.of(extensions) }).state
  assert.equal(syntaxTree(state).length, doc.length)
  return state
}

const prices = '$19.95 '.repeat(3000)
const math = '价格 $25 和 $30，公式 $x_i^2$，另有 \\(y=2\\)\n'.repeat(3000)
const prose = '普通正文段落，包含一些文字。'.repeat(1000)
measure('prices-3000', () => scanMath(prices))
measure('math-3000', () => scanMath(math))
measure('pipes-prose', () => tablePipes(prose), 100)
const body = '## 小节\n\n这里是一些正文和 **粗体**，还有更多内容。\n\n'.repeat(2000)
const doc = parsed(body, [livePreviewField, paragraphLayout, tableEditing])
measure('edit-rich', () => doc.update({ changes: { from: body.length - 6, insert: '字' }, userEvent: 'input.type' }).state)
measure('preview-rich', () => doc.update({ effects: decorationsRefreshEffect.of(null) }).state)
measure('hidden-near-end', i => hiddenRangeAt(doc, body.length - 1 - i % 500), 1000)
const table = parsed('| 甲 | 乙 | 丙 |\n|---|---|---|\n' + '| ==高亮== | `code` | $x$ |\n'.repeat(3000), [livePreviewField])
measure('preview-table', () => table.update({ effects: decorationsRefreshEffect.of(null) }).state)
measure('table-query', () => findTextMatches(table, '高亮'))
const view = {
  state: EditorState.create({ doc: 'word '.repeat(30000), extensions: searchHighlightField }),
  dispatch(spec) { this.state = this.state.update(spec).state },
}
const panel = Object.create(SearchPanel.prototype)
panel.matches = findTextMatches(view.state, 'word')
assert.equal(panel.matches.length, 30000)
panel.currentIndex = 0
panel.highlight(view, true)
measure('search-next', () => { panel.currentIndex++; panel.highlight(view, true) }, 10)
assert.equal(view.state.field(searchHighlightField).size, 30000)
const blocks = parsed(('$$\nx^2\n$$\n\n一段普通正文\n\n').repeat(1500), [])
measure('math-layout', () => blocks.update({ effects: StateEffect.appendConfig.of(paragraphLayout) }).state)

// 同一棵文本树上逐次输入。旧版本的统计函数内嵌在 main.ts。
const { readFileSync, existsSync } = await import('node:fs')
const require = createRequire(import.meta.url)
const ts = require('typescript')
const statsPath = 'src/renderer/editor/statistics.ts'
function loadStats() {
  const main = readFileSync('src/renderer/main.ts', 'utf8')
  const source = existsSync(statsPath) ? readFileSync(statsPath, 'utf8')
    : main.slice(main.indexOf('function countCharacters'), main.indexOf('function setToolbarTip')) + `
      export function documentStats(doc) {
        const text = doc.toString()
        return { characters: countCharacters(text), tokens: countTokens(text), paragraphs: countParagraphs(text) }
      }`
  const exports = {}
  new Function('exports', ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText)(exports)
  return exports.documentStats
}
const documentStats = loadStats()
let text = EditorState.create({ doc: body.repeat(5) }).doc
const { Text } = require('@codemirror/state')
const insert = Text.of(['字'])
measure('typing-stats', () => {
  text = text.replace(23, 23, insert)
  assert.equal(documentStats(text).paragraphs, 20000)
}, 5)

// 只计 reader.js 触发的 marked 解析，DOM、清洗与 WebKit 桥接不纳入计时。
const dir = 'mobile/ios/ColaMDReader/ReaderWeb'
const marked = require('../' + dir + '/marked.min.js')
const reader = {}
const root = { querySelectorAll: () => [], textContent: 'x' }
const document = { getElementById: () => root, documentElement: { dataset: {}, style: { setProperty() {} } } }
new Function('window','document','marked','DOMPurify',readFileSync(dir + '/reader.js','utf8'))(
  reader, document, marked, { sanitize: html => html })
let theme = 'dark'
measure('reader-theme', () => {
  theme = theme === 'dark' ? 'light' : 'dark'
  reader.ColaMDReader.render({ markdown: body, theme, fontSize: 18 })
  assert.equal(document.documentElement.dataset.theme, theme)
})

// 切换高亮不能丢掉相邻项、产生多个当前项，首尾循环及重新搜索后也一样。
for (const index of [29999, 0, 1, 15000]) {
  panel.currentIndex = index
  panel.highlight(view, true)
  const set = view.state.field(searchHighlightField)
  assert.equal(set.size, panel.matches.length)
  const active = []
  for (let c = set.iter(); c.value; c.next()) {
    if (c.value.spec.class === 'search-match-current') active.push(c.from)
  }
  assert.deepEqual(active, [panel.matches[index].from])
}
panel.matches = findTextMatches(view.state, 'word word')
panel.currentIndex = 0
panel.highlight(view, true)
assert.equal(view.state.field(searchHighlightField).size, 15000)
reader.ColaMDReader.render({ markdown: '# New content' })
assert.match(root.innerHTML, /New content/)
