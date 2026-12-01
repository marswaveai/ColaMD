// Shift+Tab 按结构退出容器：每按一次，只剥掉光标所在块最里面的一层容器。
//
//   · 光标在顶层列表项（不在别的列表项里）的首行：去掉列表标记，这一项成为所在容器里的普通块，
//     挂在它下面的段落、代码、子列表、引用跟着少一层缩进。前后的同级项拆成两张列表，
//     下半张有序列表的序号由 list-renumber 从 1 起算。
//   · 光标所在的块直接在引用里，而这串引用由一个列表项容纳：整块引用（连同该项里引用之后的内容）
//     退出这一层列表项，落在它的正文之后、后续同级项之前。
//   · 光标所在的块直接在引用里，引用外面不再有列表项：只把这一块移出最内层引用，
//     前后的块仍留在引用里，引用在这里断开。
//
// 嵌套列表项退一级、代码行内的缩进、列表项续行仍由 list-input 原有的逻辑处理，这里不接管。

import type { ChangeSpec, EditorState } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import type { SyntaxNode, Tree } from '@lezer/common'
import { bodyStart } from './copy-markdown'

const CONTAINER = /^(?:Blockquote|ListItem)$/
const MARKER = /^(?:QuoteMark|ListMark)$/

interface Target {
  leaf: SyntaxNode
  /** 由外到内的引用与列表项。 */
  chain: SyntaxNode[]
}

/** 这一行上的块（容器的直接子块）和它外面的容器链。 */
function blockOnLine(tree: Tree, lineTo: number): Target | null {
  let leaf: SyntaxNode | null = tree.resolveInner(lineTo, -1)
  while (leaf?.parent && !CONTAINER.test(leaf.parent.name) && leaf.parent.name !== 'Document') leaf = leaf.parent
  if (!leaf?.parent || CONTAINER.test(leaf.name)) return null
  const chain: SyntaxNode[] = []
  for (let node: SyntaxNode | null = leaf.parent; node; node = node.parent) {
    if (CONTAINER.test(node.name)) chain.unshift(node)
  }
  return { leaf, chain }
}

function isCode(node: SyntaxNode): boolean {
  return node.name === 'FencedCode' || node.name === 'CodeBlock'
}

/** 列表项是不是嵌在另一个列表项里（中间隔着引用的不算）。 */
function nestedItem(item: SyntaxNode): boolean {
  for (let node = item.parent; node; node = node.parent) {
    if (node.name === 'ListItem') return true
    if (node.name === 'Blockquote') return false
  }
  return false
}

function lastLine(state: EditorState, node: SyntaxNode): number {
  return state.doc.lineAt(Math.max(node.from, node.to - 1)).number
}

/** 去掉 `chain[depth]` 这一层在这些行上的前缀（引用的 `> `，列表项的标记或对齐缩进）。 */
function stripLayer(state: EditorState, tree: Tree, chain: SyntaxNode[], depth: number, lines: number[], extra: SyntaxNode[] = []) {
  const specs: ChangeSpec[] = []
  for (const n of lines) {
    const line = state.doc.line(n)
    const from = bodyStart(state, tree, line.from, chain.slice(0, depth))
    let to = bodyStart(state, tree, line.from, chain.slice(0, depth + 1))
    if (extra.length && n === lines[0]) to = Math.max(to, bodyStart(state, tree, line.from, [...chain.slice(0, depth + 1), ...extra]))
    if (to > from) specs.push({ from, to })
  }
  return specs
}

function range(from: number, to: number): number[] {
  return Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i)
}

/** 这一行去掉外层容器前缀后是不是空的（空行或只有 `>` 的分隔行）。 */
function blankWithin(state: EditorState, tree: Tree, chain: SyntaxNode[], n: number): boolean {
  const line = state.doc.line(n)
  return !state.sliceDoc(bodyStart(state, tree, line.from, chain), line.to).trim()
}

/** 外层容器在空行上的前缀，例如 `  >`。 */
function blankPrefix(state: EditorState, tree: Tree, chain: SyntaxNode[], n: number): string {
  const line = state.doc.line(n)
  return state.sliceDoc(line.from, bodyStart(state, tree, line.from, chain)).trimEnd()
}

/**
 * 移出容器的块前后要和相邻的文字隔开：紧贴着段落的文字会被读成它的懒续行，
 * 紧跟在段落后、不从 1 起的有序项也会。所以前后紧挨着同一容器里的非空行时各补一个空行。
 */
function separate(state: EditorState, tree: Tree, outer: SyntaxNode[], first: number, last: number, sides: { before?: boolean; after?: boolean }): ChangeSpec[] {
  const specs: ChangeSpec[] = []
  const container = outer.at(-1)
  const inside = (n: number) => n >= 1 && n <= state.doc.lines
    && (!container || (state.doc.line(n).from >= container.from && state.doc.line(n).from < container.to))
  if (sides.before && inside(first - 1) && !blankWithin(state, tree, outer, first - 1)) {
    specs.push({ from: state.doc.line(first).from, insert: blankPrefix(state, tree, outer, first) + '\n' })
  }
  if (sides.after && inside(last + 1) && !blankWithin(state, tree, outer, last + 1)) {
    specs.push({ from: state.doc.line(last).to, insert: '\n' + blankPrefix(state, tree, outer, last) })
  }
  return specs
}

/** 顶层列表项去掉列表标记，下面挂的内容跟着少一层缩进。 */
function unlist(state: EditorState, tree: Tree, target: Target, item: SyntaxNode): ChangeSpec[] {
  const depth = target.chain.indexOf(item)
  const first = state.doc.lineAt(item.from).number, last = lastLine(state, item)
  const task = item.getChild('Task')
  return [
    ...stripLayer(state, tree, target.chain, depth, range(first, last),
      task && state.doc.lineAt(task.from).number === first ? [task] : []),
    ...separate(state, tree, target.chain.slice(0, depth), first, last, { before: true, after: true }),
  ]
}

/** 列表项里的整串引用（连同该项里引用之后的内容）退出这一项，落在它的正文之后。 */
function leaveItem(state: EditorState, tree: Tree, target: Target, quote: SyntaxNode, item: SyntaxNode): ChangeSpec[] {
  const depth = target.chain.indexOf(item)
  const first = state.doc.lineAt(quote.from).number, last = lastLine(state, item)
  return [
    ...stripLayer(state, tree, target.chain, depth, range(first, last)),
    ...separate(state, tree, target.chain.slice(0, depth), first, last, { after: true }),
  ]
}

/** 这一块移出最内层引用，紧挨着的 `>` 分隔行跟着少一层，引用在这里断开。 */
function leaveQuote(state: EditorState, tree: Tree, target: Target, quote: SyntaxNode): ChangeSpec[] {
  const depth = target.chain.indexOf(quote)
  const inner = target.chain.slice(0, depth + 1)
  const leafFirst = state.doc.lineAt(target.leaf.from).number, leafLast = lastLine(state, target.leaf)
  const quoteFirst = state.doc.lineAt(quote.from).number, quoteLast = lastLine(state, quote)
  const before = leafFirst - 1 >= quoteFirst && blankWithin(state, tree, inner, leafFirst - 1)
  const after = leafLast + 1 <= quoteLast && blankWithin(state, tree, inner, leafLast + 1)
  const first = before ? leafFirst - 1 : leafFirst, last = after ? leafLast + 1 : leafLast
  return [
    ...stripLayer(state, tree, target.chain, depth, range(first, last)),
    ...separate(state, tree, target.chain.slice(0, depth), first, last, { before: !before, after: !after }),
  ]
}

/** 能按结构退出时改好文档并返回 true；其余情况交回原有的 Shift+Tab 逻辑。 */
export function outdentContainer(view: EditorView, tree: Tree, lineNumber: number): boolean {
  const { state } = view
  const line = state.doc.line(lineNumber)
  const target = blockOnLine(tree, line.to)
  if (!target || MARKER.test(target.leaf.name) && target.leaf.parent?.name !== 'ListItem') return false
  const parent = target.leaf.parent!
  let specs: ChangeSpec[] | null = null

  if (parent.name === 'ListItem') {
    // 只接管顶层项的首行；嵌套项和续段沿用原有逻辑。
    if (state.doc.lineAt(parent.from).number !== lineNumber || nestedItem(parent)) return false
    specs = unlist(state, tree, target, parent)
  } else if (parent.name === 'Blockquote') {
    if (isCode(target.leaf)) return false // 代码里只退代码行自己的缩进
    // 正文前还留着空白时，先按原逻辑退这段空白。
    if (/^[ \t]/.test(state.sliceDoc(bodyStart(state, tree, line.from, target.chain), line.to))) return false
    let top = parent
    while (top.parent?.name === 'Blockquote') top = top.parent
    const item = top.parent?.name === 'ListItem' ? top.parent : null
    // 引用写在列表标记同一行（`- > 乙`）时就是这一项本身：嵌套项照原逻辑退一级，顶层项去标记。
    if (item && state.doc.lineAt(item.from).number === state.doc.lineAt(top.from).number) {
      if (nestedItem(item)) return false
      specs = unlist(state, tree, target, item)
    } else specs = item ? leaveItem(state, tree, target, top, item) : leaveQuote(state, tree, target, parent)
  }
  if (!specs?.length) return false
  const changes = state.changes(specs)
  const { anchor, head } = state.selection.main
  view.dispatch({
    changes,
    selection: { anchor: changes.mapPos(anchor, -1), head: changes.mapPos(head, -1) },
    scrollIntoView: true,
    userEvent: 'delete.dedent',
  })
  return true
}
