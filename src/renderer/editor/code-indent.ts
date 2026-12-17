// 代码块的正文与自动缩进（#163，规范见 design.md「右键菜单」）。
//
// 正文：用 Markdown 的 CodeText 找到容器边界，再按四列制表位计算围栏缩进与跨界制表符。
// 「复制代码」和「自动缩进」都用这一份正文。
//
// 自动缩进：按围栏上标注的语言重新算每行的缩进。这是只改样子的命令：只在用户从菜单里点时执行，
// 改的只是代码行开头的空白，容器前缀、空行、多行字符串和注释里的行都不动。
// 做法是把正文放进一个只装了该语言的独立 EditorState，用 CodeMirror 的缩进服务算出每行该有的缩进，
// 再把差异按行写回原文；写回前重新解析，确认围栏和它所在的容器没有变。

import { isolateHistory } from '@codemirror/commands'
import { DocInput, type LanguageDescription, ensureSyntaxTree, getIndentation, IndentContext, indentString, indentUnit, syntaxTree, type LanguageSupport } from '@codemirror/language'
import { languages } from '@codemirror/language-data'
import { Compartment, EditorState, type ChangeSpec, type Text, type TransactionSpec } from '@codemirror/state'
import type { SyntaxNode, Tree } from '@lezer/common'
import { expandIndent } from './list-model'
import { markdownParser } from './state'

// 键是 LanguageDescription.name，值是各 Lezer 语法中应保留续行空白的节点。
const JS_LITERALS = ['TemplateString', 'String', 'BlockComment']
const JSX_LITERALS = [...JS_LITERALS, 'JSXText', 'JSXAttributeValue']
const CSS_LITERALS = ['StringLiteral', 'Comment', 'ParenthesizedContent']
const CPP_LITERALS = ['RawString', 'String', 'CharLiteral', 'BlockComment', 'LineComment', 'PreprocDirective']
const INDENT_LANGUAGES: ReadonlyMap<string, readonly string[]> = new Map([
  ['JavaScript', JS_LITERALS],
  ['TypeScript', [...JS_LITERALS, 'TemplateType']],
  ['JSX', JSX_LITERALS],
  ['TSX', [...JSX_LITERALS, 'TemplateType']],
  ['JSON', []],
  ['CSS', CSS_LITERALS],
  ['SCSS', CSS_LITERALS],
  ['LESS', CSS_LITERALS],
  ['Java', ['TextBlock', 'BlockComment']],
  ['C', CPP_LITERALS],
  ['C++', CPP_LITERALS],
  ['Rust', ['RawString', 'String', 'BlockComment']],
  ['Go', ['String', 'BlockComment']],
])

// 只收录与上述语法一致的围栏标记。高亮库的别名可以共用近似语法（例如 JSON5），
// 自动缩进会修改源码，不能复用这种匹配。
const INDENT_ALIASES = new Map([
  ['js', 'JavaScript'], ['ecmascript', 'JavaScript'], ['node', 'JavaScript'],
  ['ts', 'TypeScript'], ['cpp', 'C++'], ['rs', 'Rust'],
])
const indentLanguages = new Map<string, LanguageDescription>()
for (const language of languages) {
  if (INDENT_LANGUAGES.has(language.name)) indentLanguages.set(language.name.toLowerCase(), language)
}
for (const [alias, name] of INDENT_ALIASES) {
  const language = indentLanguages.get(name.toLowerCase())
  if (language) indentLanguages.set(alias, language)
}

const MARKDOWN_TAB_WIDTH = 4

export interface CodeLine {
  /** 正文在源码中的起点。跨界制表符同时属于 Markdown 前缀和正文。 */
  from: number
  text: string
  /** 横跨正文边界的制表符，为代码贡献的虚拟空格数。 */
  virtualIndent: number
  /** 写回时补齐的 Markdown 缩进。跨界时从制表符开始替换。 */
  prefixPadding: number
  /** 新增空白时，引用标记先消费一个可选空格。 */
  quotePadding?: boolean
}

/** 光标所在的代码块节点（围栏或缩进式）。 */
export function codeNodeAt(state: EditorState, pos: number): SyntaxNode | null {
  const tree = ensureSyntaxTree(state, Math.min(state.doc.length, state.doc.lineAt(pos).to + 1), 200)
  return tree && findCodeNode(tree, pos)
}

function findCodeNode(tree: Tree, pos: number): SyntaxNode | null {
  // 光标在代码开头时，左侧可能是块外的空白，所以两侧都看
  for (const side of [-1, 1] as const) {
    for (let node: SyntaxNode | null = tree.resolveInner(pos, side); node; node = node.parent) {
      if (node.name === 'FencedCode' || node.name === 'CodeBlock') return node
    }
  }
  return null
}

function fenceClosed(doc: Text, fence: SyntaxNode): boolean {
  const last = fence.lastChild
  return !!last && last.name === 'CodeMark' && last.from > doc.lineAt(fence.from).to
}

/** 最内层引用标记之后的列，含 Lezer 纳入前缀的一个可选空白。 */
function quoteContentColumn(text: string, end: number): number {
  const mark = end > 0 ? text.lastIndexOf('>', end - 1) : -1
  if (mark < 0) return 0
  const start = mark + 1
  return expandIndent(text.slice(0, start), 0, MARKDOWN_TAB_WIDTH)
    + Number(text[start] === ' ' || text[start] === '\t')
}

/** 最内层列表项的内容列已经包含外层列表缩进，引用会重新建立列基准。 */
function listIndentInQuote(doc: Text, node: SyntaxNode): { quoted: boolean; indent: number } {
  let mark: SyntaxNode | null = null
  let parent = node.parent
  for (; parent && parent.name !== 'Blockquote'; parent = parent.parent) {
    if (!mark && parent.name === 'ListItem') mark = parent.getChild('ListMark')
  }
  const quoted = !!parent
  if (!mark) return { quoted, indent: 0 }
  const line = doc.lineAt(mark.from)
  const end = mark.to - line.from
  const markColumn = expandIndent(line.text.slice(0, end), 0, MARKDOWN_TAB_WIDTH)
  const space = /^[ \t]*/.exec(line.text.slice(end))![0]
  const padding = expandIndent(space, markColumn, MARKDOWN_TAB_WIDTH)
  const base = quoted ? quoteContentColumn(line.text, mark.from - line.from) : 0
  // Lezer 对空列表项或五列以上的标记后空白只计一列。
  const indent = markColumn - base + (padding >= 5 || end + space.length === line.length ? 1 : padding)
  return { quoted, indent }
}

/** 代码块的正文，逐行给出代码开始的位置和内容（不含围栏行、不含容器前缀）。 */
export function codeLines(state: EditorState, node: SyntaxNode): CodeLine[] {
  return readCodeLines(state.doc, node)
}

function readCodeLines(doc: Text, node: SyntaxNode): CodeLine[] {
  const fenced = node.name === 'FencedCode'
  const open = doc.lineAt(node.from)
  const first = fenced ? open.number + 1 : open.number
  const last = fenced && fenceClosed(doc, node) ? doc.lineAt(node.lastChild!.from).number - 1 : doc.lineAt(node.to).number
  const { quoted, indent } = listIndentInQuote(doc, node)
  const openOffset = node.from - open.from
  const openBase = (quoted ? quoteContentColumn(open.text, openOffset) : 0) + indent
  const fenceIndent = fenced ? expandIndent(open.text.slice(0, openOffset), 0, MARKDOWN_TAB_WIDTH) - openBase : 4
  let child = node.firstChild
  const lines: CodeLine[] = []
  for (let n = first; n <= last; n++) {
    const line = doc.line(n)
    while (child && (child.name !== 'CodeText' || child.to <= line.from)) child = child.nextSibling
    if (!child || child.from >= line.to) {
      lines.push({ from: line.to, text: '', virtualIndent: 0, prefixPadding: 0 })
      continue
    }

    const raw = line.text
    let offset = Math.max(0, child.from - line.from)
    let column = expandIndent(raw.slice(0, offset), 0, MARKDOWN_TAB_WIDTH)
    const containerColumn = (quoted ? quoteContentColumn(raw, offset) : 0) + indent
    const targetColumn = containerColumn + fenceIndent
    while (column < targetColumn && (raw[offset] === ' ' || raw[offset] === '\t')) {
      column += raw[offset++] === '\t' ? MARKDOWN_TAB_WIDTH - column % MARKDOWN_TAB_WIDTH : 1
    }

    let virtualIndent = 0
    let prefixPadding = Math.max(0, targetColumn - column)
    if (column > targetColumn && raw[offset - 1] === '\t') {
      const tabStart = expandIndent(raw.slice(0, offset - 1), 0, MARKDOWN_TAB_WIDTH)
      if (tabStart < targetColumn) {
        virtualIndent = column - targetColumn
        prefixPadding = targetColumn - tabStart
      }
    }
    lines.push({
      from: line.from + offset - Number(virtualIndent > 0),
      text: ' '.repeat(virtualIndent) + raw.slice(offset),
      virtualIndent,
      prefixPadding,
      quotePadding: quoted && raw[offset - 1] === '>',
    })
  }
  return lines
}

export interface CodeBlockTarget {
  node: SyntaxNode
  lines: CodeLine[]
  language: LanguageDescription
}

// 同一版文档的围栏坐标不变，移动选区或再次右键时复用正文。
const codeBlocks = new WeakMap<Text, Map<number, { to: number; lines: CodeLine[]; language: LanguageDescription }>>()

/** 光标所在的围栏代码块，且标注的语言能自动缩进；否则为 null。 */
export function codeBlockAt(state: EditorState, pos: number): CodeBlockTarget | null {
  const node = codeNodeAt(state, pos)
  if (!node || node.name !== 'FencedCode') return null
  let blocks = codeBlocks.get(state.doc)
  if (!blocks) codeBlocks.set(state.doc, blocks = new Map())
  const cached = blocks.get(node.from)
  if (cached?.to === node.to) return { node, lines: cached.lines, language: cached.language }
  const info = node.getChild('CodeInfo')
  const name = info ? state.sliceDoc(info.from, info.to).trim().split(/\s+/)[0] : ''
  const language = indentLanguages.get(name.toLowerCase())
  if (!language) return null
  const lines = codeLines(state, node)
  if (!lines.length) return null
  blocks.set(node.from, { to: node.to, lines, language })
  return { node, lines, language }
}

/** 语言包是按需加载的；菜单弹出前先等它到位，才能判断这一项该不该置灰。 */
export async function loadLanguage(target: CodeBlockTarget): Promise<LanguageSupport | null> {
  try {
    return target.language.support ?? await target.language.load()
  } catch {
    return null
  }
}

export interface IndentPlan {
  /** 语言提供安全的缩进依据。 */
  supported: boolean
  /** 要改的地方；null 保留给未预先规划的调用方。 */
  changes: ChangeSpec[] | null
}

// 从不会被局部命令改写的行里取有限个有效缩进样本。
const UNIT_SAMPLE_LINES = 128

/** 菜单只需确认至少有一行可改，点击后再生成完整修改。 */
export function planIndentForMenu(state: EditorState, target: CodeBlockTarget, support: LanguageSupport): IndentPlan {
  return planIndentation(state, target, support, true)
}

const unitSlot = new Compartment()

function codeState(lines: string[], support: LanguageSupport, unit: string, tabSize: number) {
  const code = EditorState.create({ doc: lines.join('\n'), extensions: [support, unitSlot.of(indentUnit.of(unit)), EditorState.tabSize.of(tabSize)] })
  const tree = ensureSyntaxTree(code, code.doc.length, 2000)
  // ensureSyntaxTree 推进解析器；空事务把完整语法树发布给 getIndentation。
  return { code: tree && tree !== syntaxTree(code) ? code.update().state : code, tree }
}

function preservesIndent(code: EditorState, tree: Tree, languageName: string, names: readonly string[], from: number, n: number): boolean {
  // C/C++ 的反斜杠换行在分词前拼接，改续行前缀可能拆开 token。
  if ((languageName === 'C' || languageName === 'C++') && n > 1 && /\\[ \t]*$/.test(code.doc.line(n - 1).text)) return true
  if (!names.length) return false
  for (let node: SyntaxNode | null = tree.resolveInner(from, 1); node; node = node.parent) {
    if (names.includes(node.name) && (node.from < from || node.name === 'JSXText')) return true
  }
  return false
}

function* lineNumbers(from: number, to: number) {
  for (let n = from; n <= to; n++) yield n
}

function* reindent(
  code: EditorState, tree: Tree, languageName: string, names: readonly string[], rows: Iterable<number>,
  baseline?: (start: number) => number,
) {
  const updated = new Map<number, number>()
  const context = new IndentContext(code, { overrideIndentation: start => updated.get(start) ?? baseline?.(start) ?? -1 })
  for (const n of rows) {
    const line = code.doc.line(n)
    const oldIndent = /^[ \t]*/.exec(line.text)![0]
    if (oldIndent.length === line.length || preservesIndent(code, tree, languageName, names, line.from, n)) continue
    const indent = getIndentation(context, line.from)
    if (indent === null) continue
    const insert = indentString(code, indent)
    if (insert === oldIndent) continue
    updated.set(line.from, indent)
    yield { n, oldIndent: oldIndent.length, insert }
  }
}

const DEFAULT_UNIT = '  '
const TAB_UNIT = '\t'

/** 用两种单位找出一行中随缩进层级变化的部分，跳过括号对齐等固定列。 */
function sampledUnits(
  base: EditorState, tree: Tree, languageName: string, names: readonly string[], candidates: number[], baseline?: (start: number) => number,
) {
  let anchor = -1
  const context = (state: EditorState) => new IndentContext(state, {
    overrideIndentation(start) {
      anchor = start
      return 0
    },
  })
  const one = context(base.update({ effects: unitSlot.reconfigure(indentUnit.of(' ')) }).state)
  const two = context(base)
  const widths = new Map<number, number>()
  const sample: number[] = []
  let hasTabs = false
  const buckets = Math.min(candidates.length, UNIT_SAMPLE_LINES)
  for (let bucket = 0; bucket < buckets; bucket++) {
    const fromIndex = Math.floor(bucket * candidates.length / buckets)
    const toIndex = Math.floor((bucket + 1) * candidates.length / buckets)
    const step = bucket === buckets - 1 ? -1 : 1
    for (let i = step === 1 ? fromIndex : toIndex - 1; fromIndex <= i && i < toIndex; i += step) {
      const n = candidates[i]
      const { from, text } = base.doc.line(n)
      if (preservesIndent(base, tree, languageName, names, from, n)) continue
      anchor = -1
      const first = getIndentation(one, from)
      const reference = anchor
      anchor = -1
      const second = getIndentation(two, from)
      if (first === null || second === null) continue
      sample.push(n)
      const whitespace = /^[ \t]*/.exec(text)![0]
      hasTabs ||= /^\t+$/.test(whitespace)
      const levels = second - first
      if (levels > 0 && reference === anchor && !whitespace.includes('\t')) {
        const parent = anchor < 0 || baseline?.(anchor) === 0 ? 0
          : one.countColumn(/^[ \t]*/.exec(base.doc.lineAt(anchor).text)![0])
        const width = (whitespace.length - parent - (first - levels)) / levels
        if (Number.isInteger(width) && width > 0) widths.set(width, (widths.get(width) ?? 0) + 1)
      }
      break
    }
  }
  return { sample, hasTabs, widths }
}

/** 对语法样本验证推导出的单位，以实际需改行数决定，平局优先两格和常见样本。 */
function chooseUnit(
  lines: CodeLine[], languageName: string, names: readonly string[], support: LanguageSupport,
  tabSize: number, fromLine: number, toLine: number,
) {
  const { code: base, tree } = codeState(lines.map(line => line.text), support, DEFAULT_UNIT, tabSize)
  if (!tree) return null
  // 错误恢复可能把多行字面量拆成普通语句。树有错误时无法保证行首空白的归属。
  let hasError = false
  tree.iterate({ enter(node) {
    if (node.type.isError) hasError = true
    if (hasError) return false
  } })
  if (hasError) return null
  const whole = fromLine === 1 && toLine === lines.length
  const baseline = whole ? undefined : (start: number) => {
    const n = base.doc.lineAt(start).number
    return n >= fromLine && n <= toLine ? 0 : -1
  }
  const all: number[] = []
  for (let i = 0; i < lines.length; i++) {
    if (/^[ \t]+\S/.test(lines[i].text)) all.push(i + 1)
  }
  const untouched = whole ? all : all.filter(n => n < fromLine || n > toLine)
  const { sample, hasTabs, widths } = sampledUnits(base, tree, languageName, names, untouched.length ? untouched : all, untouched.length ? baseline : undefined)
  const units = [
    ...(hasTabs ? [TAB_UNIT] : []),
    DEFAULT_UNIT,
    ...[...widths].filter(([width]) => width !== DEFAULT_UNIT.length)
      .sort((a, b) => b[1] - a[1]).slice(0, 8).map(([width]) => ' '.repeat(width)),
  ]
  let best = base
  let fewest = Infinity
  for (const unit of units) {
    // 只改缩进单位，CodeMirror 沿用同一棵语言树。
    const code = unit === DEFAULT_UNIT ? base : base.update({ effects: unitSlot.reconfigure(indentUnit.of(unit)) }).state
    let count = 0
    for (const _ of reindent(code, tree, languageName, names, sample, baseline)) {
      if (++count >= fewest) break
    }
    if (count < fewest) {
      best = code
      fewest = count
    }
    if (!count) break
  }
  return { code: best, tree }
}

interface CachedIndent {
  doc: Text
  support: LanguageSupport
  languageName: string
  tabSize: number
  fromLine: number
  toLine: number
  plan: NonNullable<ReturnType<typeof chooseUnit>>
  menu?: { fromLine: number; toLine: number; result: IndentPlan }
}

// 正文数组由同一版文档的围栏共用。只保留最近一次选区的菜单结果。
const codePlans = new WeakMap<CodeLine[], CachedIndent>()

/** 返回半开选区实际覆盖的首末正文行。 */
function selectedCodeLines(state: EditorState, lines: CodeLine[]) {
  const range = state.selection.main
  if (range.empty || !lines.length) return { fromLine: 1, toLine: lines.length }
  const first = state.doc.lineAt(lines[0].from).number
  let fromLine = Math.max(1, state.doc.lineAt(range.from).number - first + 1)
  let toLine = Math.min(lines.length, state.doc.lineAt(range.to).number - first + 1)
  const intersects = (n: number) => {
    const line = lines[n - 1]
    const end = state.doc.lineAt(line.from).to
    return Math.max(line.from, range.from) < Math.min(end, range.to)
  }
  while (fromLine <= toLine && !intersects(fromLine)) fromLine++
  while (fromLine <= toLine && !intersects(toLine)) toLine--
  return { fromLine, toLine }
}

/** 算出要改的地方。非空选区只缩进与正文相交的行，空选区缩进整块。 */
export function planIndent(state: EditorState, target: CodeBlockTarget, support: LanguageSupport): IndentPlan {
  return planIndentation(state, target, support, false)
}

function planIndentation(state: EditorState, target: CodeBlockTarget, support: LanguageSupport, menu: boolean): IndentPlan {
  const { lines, language, node } = target
  const names = INDENT_LANGUAGES.get(language.name)
  if (!names || !lines.length) return { supported: false, changes: [] }
  const { fromLine, toLine } = selectedCodeLines(state, lines)
  if (fromLine > toLine) return { supported: true, changes: [] }
  let cached = codePlans.get(lines)
  if (cached?.doc !== state.doc || cached.support !== support || cached.languageName !== language.name || cached.tabSize !== state.tabSize
    || cached.fromLine !== fromLine || cached.toLine !== toLine) {
    const plan = chooseUnit(lines, language.name, names, support, state.tabSize, fromLine, toLine)
    if (!plan) return { supported: false, changes: [] }
    cached = { doc: state.doc, support, languageName: language.name, tabSize: state.tabSize, fromLine, toLine, plan }
    codePlans.set(lines, cached)
  }
  if (menu && cached.menu?.fromLine === fromLine && cached.menu.toLine === toLine) return cached.menu.result
  const result = computeIndentation(state, target, names, cached.plan, fromLine, toLine, menu)
  if (menu) cached.menu = { fromLine, toLine, result }
  return result
}

function computeIndentation(
  state: EditorState, target: CodeBlockTarget, names: readonly string[], plan: CachedIndent['plan'],
  fromLine: number, toLine: number, menu: boolean,
): IndentPlan {
  const { lines, language, node } = target
  const mark = node.firstChild!
  const fence = state.sliceDoc(mark.from, mark.to)
  const closer = new RegExp('^[ \t]*' + fence + fence[0] + '*[ \t\r]*$')
  // 普通行的改动从 Markdown 前缀之后开始，且非空正文不会变成围栏。
  // 需要重建空白前缀或可能闭合围栏时，仍用真实 Markdown 解析校验整笔修改。
  let needsValidation = false
  for (let i = fromLine - 1; i < toLine; i++) {
    const line = lines[i]
    if (line.virtualIndent || line.prefixPadding || line.quotePadding || closer.test(line.text)) {
      needsValidation = true
      break
    }
  }
  const changes: ChangeSpec[] = []
  const rows = () => lineNumbers(fromLine, toLine)
  const edits = reindent(plan.code, plan.tree, language.name, names, rows())
  const first = edits.next()
  for (let edit = first; !edit.done; edit = edits.next()) {
    const { n, oldIndent, insert } = edit.value
    if (menu && !needsValidation) return { supported: true, changes: null }
    const { from, virtualIndent, prefixPadding, quotePadding } = lines[n - 1]
    const sourceIndent = oldIndent - virtualIndent + Number(virtualIndent > 0)
    const padding = prefixPadding + Number(quotePadding && !!insert)
    changes.push({ from, to: from + sourceIndent, insert: ' '.repeat(padding) + insert })
  }
  const supported = changes.length > 0 || languageKnowsIndent(plan.code)
  return { supported, changes: needsValidation && !validateIndent(state, target, changes) ? [] : changes }
}

/** 找到一个语言缩进规则可处理的正文行即可。 */
function languageKnowsIndent(code: EditorState): boolean {
  const context = new IndentContext(code)
  for (let n = 1; n <= code.doc.lines; n++) {
    const line = code.doc.line(n)
    if (/\S/.test(line.text) && getIndentation(context, line.from) !== null) return true
  }
  return false
}

/** 用未修改的代码字符确认每一个正文行仍由同一个围栏持有。 */
function validateIndent(state: EditorState, target: CodeBlockTarget, changes: ChangeSpec[]) {
  if (!changes.length) return null
  const set = state.changes(changes)
  const doc = set.apply(state.doc)
  const before = target.node
  const end = doc.lineAt(set.mapPos(before.to, 1)).to + 1
  const parse = markdownParser.startParse(new DocInput(doc))
  if (end < doc.length) parse.stopAt(end)
  let tree = parse.advance()
  while (!tree) tree = parse.advance()
  const after = findCodeNode(tree, set.mapPos(before.from))
  if (!after || after.name !== before.name) return null

  const sameNode = (old: SyntaxNode, updated: SyntaxNode) =>
    old.name === updated.name && set.mapPos(old.from, -1) === updated.from && set.mapPos(old.to, 1) === updated.to
  for (let old: SyntaxNode | null = before, updated: SyntaxNode | null = after; old || updated;
    old = old.parent, updated = updated.parent) {
    if (!old || !updated || old.name !== updated.name || set.mapPos(old.from, -1) !== updated.from) return null
  }

  if (!sameNode(before, after)) return null

  const oldClose = fenceClosed(state.doc, before) ? before.lastChild : null
  const newClose = fenceClosed(doc, after) ? after.lastChild : null
  if (oldClose ? !newClose || !sameNode(oldClose, newClose) : newClose) return null

  const oldText = before.getChildren('CodeText'), newText = after.getChildren('CodeText')
  if (oldText.length !== newText.length) return null
  for (let index = 0; index < oldText.length; index++) {
    if (state.doc.lineAt(oldText[index].from).number !== doc.lineAt(newText[index].from).number
      || state.doc.lineAt(oldText[index].to).number !== doc.lineAt(newText[index].to).number) return null
  }
  const body = readCodeLines(doc, after)
  if (body.length !== target.lines.length) return null
  for (let index = 0; index < body.length; index++) {
    const old = target.lines[index], updated = body[index]
    const content = old.text.replace(/^[ \t]*/, '')
    if (content !== updated.text.replace(/^[ \t]*/, '')) return null
    if (state.doc.lineAt(old.from).number !== doc.lineAt(updated.from).number) return null
    if (content) {
      const oldLine = state.doc.lineAt(old.from), newLine = doc.lineAt(updated.from)
      if (set.mapPos(oldLine.to - content.length, 1) !== newLine.to - content.length) return null
    }
  }
  return set
}

/** 生成一次事务，保留独立的撤销边界。 */
export function indentCodeBlock(state: EditorState, target: CodeBlockTarget, support: LanguageSupport, plan?: IndentPlan): TransactionSpec | null {
  if (plan && !plan.supported) return null
  const changes = plan?.changes
  if (changes) {
    const set = validateIndent(state, target, changes)
    return set ? { changes: set, annotations: isolateHistory.of('full') } : null
  }
  const computed = planIndent(state, target, support).changes
  return computed?.length ? { changes: computed, annotations: isolateHistory.of('full') } : null
}
