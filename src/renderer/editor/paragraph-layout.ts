// 段落分隔只参与排版，不改源码。真正的空段落仍有正常行高。
// 跨行替换必须由 StateField 提供；光标同时把这些区间当作原子，避免盲打。
import { EditorSelection, EditorState, Prec, StateField, Transaction, type ChangeDesc, type Extension, type Range, type SelectionRange } from '@codemirror/state'
import { Decoration, EditorView, WidgetType, keymap, type DecorationSet } from '@codemirror/view'
import { syntaxTree } from '@codemirror/language'
import type { SyntaxNode, Tree } from '@lezer/common'
import { excludedRanges, frontmatterRange, scanMath, type Excluded } from './math-scan'
import { relocateCursor, verticalGoal } from './vertical-cursor'
import { countQuotes, parseListLine, QUOTE_PREFIX_RE } from './list-model'

interface Block {
  from: number
  to: number
  contentFrom: number
  heading: number
  prose: boolean
}
interface Gap { from: number; to: number; right: number }
interface Layout {
  decorations: DecorationSet
  atomic: DecorationSet
  gaps: Gap[]
  blocks: Block[]
  protected: { from: number; to: number }[]
  cursorRanges: { from: number; to: number }[]
  // 容器内部单块排版时，这一块自己的范围（顶层块在 blocks 里）。
  own?: Block
}

class Separator extends WidgetType {
  eq(other: WidgetType): boolean { return other instanceof Separator }
  toDOM(): HTMLElement {
    const span = document.createElement('span')
    span.className = 'cm-md-paragraph-separator'
    span.setAttribute('aria-hidden', 'true')
    return span
  }
}
const separatorWidget = new Separator()

// 复杂块有自己的内边距和 widget，不能用通用行 padding 覆盖。
class BlockSpace extends WidgetType {
  constructor(readonly heading: number, readonly quoted = false) { super() }
  eq(other: BlockSpace): boolean { return other.heading === this.heading && other.quoted === this.quoted }
  toDOM(): HTMLElement {
    const space = document.createElement('div')
    // 引用里的留白带着引用竖线和底色，否则竖线在块之间断开。
    space.className = 'cm-md-block-space' + (this.heading ? ` cm-md-after-heading${this.heading}` : '')
      + (this.quoted ? ' cm-md-blockquote' : '')
    space.setAttribute('aria-hidden', 'true')
    return space
  }
}

/** 内部可以再分块的容器，以及它们里面不算块的标记节点。 */
const CONTAINERS = new Set(['Blockquote', 'BulletList', 'OrderedList', 'ListItem'])
const CONTAINER_MARKS = new Set(['QuoteMark', 'ListMark'])
/** 自带底色或外框的块：留白画成单独的块，不能用行内边距挤进它们的第一行。 */
const SPACED_BLOCKS = new Set(['Table', 'FencedCode', 'CodeBlock', 'HTMLBlock'])

interface Protection {
  text: string
  hasMath: boolean
  front: Excluded | null
  math: ReturnType<typeof scanMath>
  tree: Tree
  doc: EditorState['doc']
}
const codeRanges = new WeakMap<Tree, Excluded[]>()

// 只在块边界未变、无公式的块内部替换字母数字时映射，避免改变定界符与代码排除区。
function canMapProtection(state: EditorState, nodes: SyntaxNode[], previous: IncrementalLayout,
  changes: ChangeDesc, front: Excluded | null): boolean {
  const old = previous.protection, parts = previous.parts.slice(0, -1)
  if (changes.empty || nodes.length !== parts.length || !!old.front !== !!front
    || front && front.to !== changes.mapPos(old.front!.to, 1)) return false
  if (!nodes.every((node, index) => {
    const part = parts[index]
    return node.name === part.name && node.from === changes.mapPos(part.from, -1)
      && node.to === changes.mapPos(part.to, 1)
  })) return false
  let safe = true
  changes.iterChangedRanges((from, to, next, end) => {
    const part = parts.find(part => !part.skipped && from > part.from && to < part.to)
    if (!part || /[$\\]/.test(old.doc.sliceString(part.from, part.to))
      || !/^[\p{L}\p{N}]*$/u.test(old.doc.sliceString(from, to) + state.doc.sliceString(next, end))) safe = false
  })
  return safe
}

function protection(state: EditorState, nodes?: SyntaxNode[], previous?: IncrementalLayout, changes?: ChangeDesc): Protection {
  const doc = state.doc, tree = syntaxTree(state), old = previous?.protection
  if (old?.doc === doc && old.tree === tree) return old
  let text: string | undefined
  const source = (): string => text ??= doc.toString()
  const front = doc.sliceString(0, 3) !== '---' ? null
    : old?.front && changes && !changes.touchesRange(0, old.front.to)
      ? { from: 0, to: changes.mapPos(old.front.to, 1) } : frontmatterRange(source())
  const finish = (math: ReturnType<typeof scanMath>, hasMath: boolean): Protection => ({
    get text() { return source() }, front, math, hasMath, tree, doc,
  })
  if (old && !old.hasMath && changes) {
    let insertedMath = false
    changes.iterChangedRanges((_from, _to, from, to) => { insertedMath ||= /[$\\]/.test(doc.sliceString(from, to)) })
    if (!insertedMath) return finish([], false)
  }
  if (old && changes && nodes && previous && canMapProtection(state, nodes, previous, changes, front)) {
    return finish(old.math.map(range => ({ ...range,
      from: changes.mapPos(range.from, -1), to: changes.mapPos(range.to, 1),
    })), old.hasMath)
  }
  const hasMath = /[$\\]/.test(source())
  if (!hasMath) return finish([], false)
  const excluded = nodes ? [...(front ? [front] : []), ...nodes.flatMap(node => {
    const tree = node.tree ?? node.toTree()
    let ranges = codeRanges.get(tree)
    if (!ranges) { ranges = excludedRanges('', tree); codeRanges.set(tree, ranges) }
    return ranges.map(range => ({ from: node.from + range.from, to: node.from + range.to }))
  })] : excludedRanges(source(), tree)
  return finish(scanMath(source(), excluded).filter(range => range.block), true)
}

function hasBlockWrapper(state: EditorState, pos: number): boolean {
  return state.facet(EditorView.blockWrappers).some(ranges => {
    if (typeof ranges === 'function') return false
    for (let cursor = ranges.iter(pos); cursor.value && cursor.from <= pos; cursor.next()) {
      if (cursor.to > pos) return true
    }
    return false
  })
}

// 各数组按源码位置排列。找第一个终点 >= pos 的区间，调用方决定端点是否包含。
function firstEndingAtOrAfter<T extends { to: number }>(ranges: readonly T[], pos: number, end?: (range: T) => number): number {
  let lo = 0, hi = ranges.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if ((end ? end(ranges[mid]) : ranges[mid].to) < pos) lo = mid + 1
    else hi = mid
  }
  return lo
}

function overlapsMath(math: Protection['math'], node: SyntaxNode): boolean {
  const range = math[firstEndingAtOrAfter(math, node.from + 1)]
  return !!range && range.from < node.to
}

/** 增量更新时单独排容器里的一块：nodes 只有这一块，previous 是同一容器里的上一块。 */
interface Scope {
  container: SyntaxNode
  quoted: boolean
  leading: boolean
  // 引用末尾的空 `>` 行，此时 nodes 为空。
  close?: boolean
}

interface LayoutOptions {
  nodes?: SyntaxNode[]
  previous?: Block | null
  tail?: boolean
  protection?: Protection
  empty?: boolean
  leading?: boolean
  // 不展开容器内部：增量更新把容器里的块拆成各自的部分。
  flat?: boolean
  scope?: Scope
}

function buildLayout(state: EditorState, options: LayoutOptions = {}): Layout {
  const { nodes, tail = true, protection: protectedRanges = protection(state), empty = true, flat = false, scope } = options
  let previous = options.previous ?? null
  const { front, math } = protectedRanges
  const decorations: { from: number; to: number; value: Decoration }[] = []
  const gaps: Gap[] = []
  /**
   * 隐藏 fromLine 与 toLine 之间的分隔空行。留下来看得见的空行是可输入的空段：
   * 按它打字后会成为的正文段来排（同样的段距，紧跟标题时用标题后的段距），打字前后不跳。
   * after 为空表示文首、引用开头这类空段打字后成为首段的地方，不加段距；tail 表示 toLine 自己也是空段（文末、引用末尾）。
   */
  const separator = (fromLine: number, toLine: number, after?: { heading: number; tail?: boolean }): void => {
    // 每组换行保留最后一个来断行。空段落落在两组之间，输入后左右各有完整分隔。
    // 不能把所有隐藏字符集中放前面，否则在空段打字会得到三行换行 + 一行换行。
    let line = fromLine
    let first = true
    const empty = (number: number): void => {
      if (!after) return
      const at = state.doc.line(number).from
      const heading = first && after.heading ? ` cm-md-after-heading${after.heading}` : ''
      decorations.push({ from: at, to: at, value: Decoration.line({ class: 'cm-md-flow-paragraph' + heading }) })
      first = false
    }
    while (line < toLine) {
      const remaining = toLine - line
      // Enter 留下带容器缩进的空段。它后面即使紧接列表项，也得保留本行。
      const editingBlank = remaining === 3 && line === fromLine
        && /[ \t]$/.test(state.doc.line(line + 2).text) && blankText(state.doc.line(line + 2).text)
      const width = remaining === 1 ? 1 : remaining % 2 === 1 && line === fromLine && !editingBlank ? 3 : 2
      const from = state.doc.line(line).to
      const to = state.doc.line(line + width - 1).to
      line += width
      if (to > from) {
        // 空段那一行的 `>`、缩进也藏在分隔里：光标停在它们后面，退格就是撤掉这个空段。
        const next = line < toLine || (after?.tail && line === toLine) ? state.doc.line(line) : null
        gaps.push({ from, to, right: to + 1 + (next ? /^[ \t>]*/.exec(next.text)![0].length : 0) })
        decorations.push({ from, to, value: Decoration.replace({ widget: separatorWidget }) })
      }
      if (line < toLine) empty(line)
    }
    if (after?.tail && toLine > fromLine) empty(toLine)
  }
  // 引用、列表内部的块之间和顶层一样只靠排版分隔：空行（引用里是只剩 `>` 的行）不再画成
  // 一整行可点的空行。紧挨着的块（紧凑列表、段落接子列表）不加间距，和源码的松紧一致。
  const step = (container: SyntaxNode, quoted: boolean, child: SyntaxNode, last: Block | null, leading: boolean): Block => {
    const inQuote = quoted || container.name === 'Blockquote'
    const block = layoutBlock(state, child)
    const first = state.doc.lineAt(block.from).number
    // 引用开头的空 `>` 行和文首空行一样：两两收起，留一行可输入的空段。
    if (leading && container.name === 'Blockquote') {
      const start = state.doc.lineAt(container.from)
      if (first > start.number && /^(?:[ \t>]*\n)*$/.test(state.doc.sliceString(start.from, block.from))) {
        separator(start.number, first)
        reach(first)
      }
    }
    const end = last ? state.doc.lineAt(last.to).number : 0
    if (last && first - end > 1 && /^\n(?:[ \t>]*\n)*$/.test(state.doc.sliceString(last.to, block.from))) {
      const emptyParagraph = first - end - 1 >= 3
      separator(end, first, { heading: last.heading })
      reach(first)
      if (SPACED_BLOCKS.has(child.name)) {
        decorations.push({
          from: block.from, to: block.from,
          value: Decoration.widget({ widget: new BlockSpace(emptyParagraph ? 0 : last.heading, inQuote), block: child.name !== 'Table' || hasBlockWrapper(state, child.from), side: -1 }),
        })
      } else {
        const classes = ['cm-md-flow-paragraph', !emptyParagraph && last.heading ? `cm-md-after-heading${last.heading}` : ''].filter(Boolean).join(' ')
        decorations.push({ from: block.from, to: block.from, value: Decoration.line({ class: classes }) })
      }
    }
    return block
  }
  // 引用末尾的空 `>` 行和文末一样：只留最后一行可输入的空段，回车新起的一段才看得见。
  const close = (container: SyntaxNode, last: Block): void => {
    if (container.name !== 'Blockquote') return
    const end = state.doc.lineAt(last.to).number
    const close = state.doc.lineAt(Math.max(container.from, container.to - 1)).number
    if (close - end >= 2) separator(end, close, { heading: last.heading, tail: true })
  }
  const inner = (container: SyntaxNode, quoted: boolean): void => {
    let last: Block | null = null
    let leading = true
    for (let child = container.firstChild; child; child = child.nextSibling) {
      if (CONTAINER_MARKS.has(child.name) || blankQuote(child)) continue
      if (overlapsMath(math, child)) {
        last = null
        leading = false
        continue
      }
      const block = step(container, quoted, child, last, leading)
      leading = false
      if (CONTAINERS.has(child.name)) inner(child, quoted || container.name === 'Blockquote')
      last = block
    }
    if (last) close(container, last)
  }
  // 越过块间分隔后，下一行开头被藏起来的引用标记、缩进也算进同一段导航区间，
  // 光标不会停在 `>` 前面，打的字也就不会跑出引用、列表。
  const reach = (lineNumber: number): void => {
    const line = state.doc.line(lineNumber)
    const gap = gaps.at(-1)
    const prefix = /^[ \t>]*/.exec(line.text)![0].length
    if (gap && gap.right === line.from && prefix) gap.right = line.from + prefix
  }
  const blocks: Block[] = []
  let own: Block | undefined
  if (scope) {
    if (scope.close) close(scope.container, previous!)
    else own = step(scope.container, scope.quoted, nodes![0], previous, scope.leading)
  }
  const children = scope ? [] : nodes ?? topBlocks(state)
  for (const node of children) {
    // 属性区不参与正文排版；块公式可能横跨多个 Paragraph 节点，不能拆它内部的空行。
    if ((front && node.from < front.to) || overlapsMath(math, node)
      || node.name === 'LinkReference') {
      previous = null
      continue
    }
    const block = layoutBlock(state, node)
    const first = state.doc.lineAt(block.from)
    blocks.push(block)
    if (!previous && !front && (options.leading ?? true) && /^[ \t\n]*$/.test(state.doc.sliceString(0, block.from))) {
      separator(1, first.number)
    }
    let connected = false
    let emptyParagraph = false
    if (previous) {
      const between = state.doc.sliceString(previous.to, block.from)
      if (/^\n(?:[ \t]*\n)*$/.test(between)) {
        connected = true
        // 0/1/2 个空行只作分隔，三个起保留可输入空段。
        const blankCount = first.number - state.doc.lineAt(previous.to).number - 1
        emptyParagraph = blankCount >= 3
        separator(state.doc.lineAt(previous.to).number, first.number, { heading: previous.heading })
      }
    }
    if (block.prose) {
      const classes = [
        !block.heading && connected ? 'cm-md-flow-paragraph' : '',
        connected && !emptyParagraph && previous?.heading ? `cm-md-after-heading${previous.heading}` : '',
      ].filter(Boolean).join(' ')
      if (classes) decorations.push({ from: block.from, to: block.from, value: Decoration.line({ class: classes }) })
    } else if (connected) {
      // 未包装的表格共用行盒以保留实测表高；行包装里的留白不能挤进表头。
      decorations.push({
        from: block.from, to: block.from,
        value: Decoration.widget({ widget: new BlockSpace(emptyParagraph ? 0 : previous!.heading), block: node.name !== 'Table' || hasBlockWrapper(state, node.from), side: -1 }),
      })
    }
    if (CONTAINERS.has(node.name) && !flat) inner(node, false)
    previous = block
  }
  // 文末保留可输入的空段落。一次 Enter 插入两个换行，屏幕上只新增一段。
  if (!scope && tail && previous) {
    const tail = state.doc.sliceString(previous.to)
    // 空行里可以有空格、制表符：列表项续段里回车新起的一段，光标那行带着缩进。
    if (/^(?:\n[ \t]*){2,}$/.test(tail)) {
      separator(state.doc.lineAt(previous.to).number, state.doc.lines, { heading: previous.heading, tail: true })
    }
  } else if (!scope && tail && empty && blocks.length === 0 && /^\n+$/.test(protectedRanges.text)) {
    separator(1, state.doc.lines)
  }
  // 标题的隐藏 # 与前面的分隔组成同一段导航区间，右移后打字直接落在标题文字。
  const cursorRanges: { from: number; to: number }[] = []
  const hidden = [
    ...gaps.map(gap => ({ from: gap.from, to: gap.right, heading: false })),
    ...blocks.filter(block => block.contentFrom > block.from).map(block => ({ from: block.from, to: block.contentFrom, heading: true })),
  ].sort((a, b) => a.from - b.from)
  for (const range of hidden) {
    const last = cursorRanges.at(-1)
    if (last && (range.from < last.to || range.from === last.to && range.heading)) last.to = Math.max(last.to, range.to)
    else cursorRanges.push({ from: range.from, to: range.to })
  }
  return {
    decorations: Decoration.set(decorations.map(item => item.value.range(item.from, item.to)), true),
    atomic: Decoration.set(cursorRanges.map(range => Decoration.replace({}).range(range.from, range.to)), true),
    gaps, blocks, protected: nodes ? [] : [...(front ? [front] : []), ...math], cursorRanges, own,
  }
}

/** 只有 `>` 的嵌套引用：和只剩标记的行一样算空行，不当成一块。 */
function blankQuote(node: SyntaxNode): boolean {
  if (node.name !== 'Blockquote') return false
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name !== 'QuoteMark' && !blankQuote(child)) return false
  }
  return true
}

/** 空行：引用里只剩标记的行也算。 */
const blankText = (text: string) => /^[ \t>]*$/.test(text)

function layoutBlock(state: EditorState, node: SyntaxNode): Block {
  const first = state.doc.lineAt(node.from)
  const heading = /^ATXHeading([1-6])$/.exec(node.name)
  const marker = heading ? /^ {0,3}#{1,6}[ \t]+/.exec(first.text) : null
  // HTMLBlock 的 to 可以恰好是下一行行首，不能把那一行分隔空行算进块里。
  let last = state.doc.lineAt(Math.max(node.from, node.to - 1)).number
  // 松散列表的项会把后面的分隔空行包进来，块终点按最后一行有字的行算。
  if (/^(?:BulletList|OrderedList|ListItem)$/.test(node.name)) {
    const end = last
    while (last > first.number && blankText(state.doc.line(last).text)) last--
    // 顶层分隔不接受引用标记。容器内末项的引用会自行排版两行起的收尾空行。列表不能再把这段交给外层分隔。
    if (end - last >= 2 && node.parent?.name !== 'Document') {
      let child = node.lastChild
      while (child) {
        if (CONTAINER_MARKS.has(child.name) || blankQuote(child)) child = child.prevSibling
        else if (/^(?:BulletList|OrderedList|ListItem)$/.test(child.name)) child = child.lastChild
        else {
          if (child.name === 'Blockquote') {
            const close = state.doc.lineAt(child.to - 1).number
            if (close - last >= 2) last = close
          }
          break
        }
      }
    }
  }
  return {
    from: first.from,
    to: state.doc.line(last).to,
    contentFrom: first.from + (marker?.[0].length ?? 0),
    heading: heading ? Number(heading[1]) : 0,
    prose: node.name === 'Paragraph' || !!heading || plainList(state, node),
  }
}

/**
 * 标记后面不是空格的「列表」（`-\t`、`1.\t`、孤零零一个 `-`）：CommonMark 认它是列表项，
 * 渲染层却只在标记后跟空格时才画成列表（见 live-preview 的 hasListSpace），屏幕上就是
 * 一行普通文字。回车和留白跟着屏幕走，按正文处理；只要有一项真画成了列表，整块仍是列表。
 */
function plainList(state: EditorState, node: SyntaxNode): boolean {
  if (node.name !== 'BulletList' && node.name !== 'OrderedList') return false
  // 子列表也算：伪列表项下面挂着真列表时，那几行屏幕上是列表。真列表在第一个标记就返回。
  const cursor = node.cursor()
  while (cursor.next() && cursor.from < node.to) {
    if (cursor.name === 'ListMark' && state.doc.sliceString(cursor.to, cursor.to + 1) === ' ') return false
  }
  return true
}

function topBlocks(state: EditorState): SyntaxNode[] {
  const nodes: SyntaxNode[] = []
  for (let node = syntaxTree(state).topNode.firstChild; node; node = node.nextSibling) nodes.push(node)
  return nodes
}

interface LayoutPart {
  from: number
  to: number
  name: string
  // 所在容器（顶层为 -1）：同样边界的块换了容器，排法不同。
  parent: number
  previous: Block | null
  skipped: boolean
  wrapped: boolean
  leading: boolean
  layout: Layout
  // 改动碰到这一段就要重排：从上一块结尾到本块结尾后一行。
  touchFrom: number
  touchTo: number
  // 这一份排版里最靠后的位置；整份都在改动之前的不用映射。
  end: number
}
interface IncrementalLayout extends Layout {
  parts: LayoutPart[]
  protection: Protection
}

function mapLayout(layout: Layout, changes: ChangeDesc): Layout {
  const range = <T extends { from: number; to: number }>(item: T): T => ({
    ...item, from: changes.mapPos(item.from, -1), to: changes.mapPos(item.to, 1),
  })
  // 各部分的装饰只用来认出要换掉的那几个，不需要跟着映射；位置都在部分的 touchFrom 到 end 之间。
  return {
    decorations: layout.decorations, atomic: layout.atomic,
    gaps: layout.gaps.map(item => ({ ...range(item), right: changes.mapPos(item.right, 1) })),
    blocks: layout.blocks.map(item => ({ ...range(item), contentFrom: changes.mapPos(item.contentFrom, -1) })),
    protected: layout.protected.map(range), cursorRanges: layout.cursorRanges.map(range),
    own: layout.own && mapBlock(layout.own, changes),
  }
}

function mapBlock(block: Block, changes: ChangeDesc): Block {
  return { ...block, from: changes.mapPos(block.from, -1), to: changes.mapPos(block.to, 1), contentFrom: changes.mapPos(block.contentFrom, -1) }
}

function layoutEnd(layout: Layout, to: number): number {
  let end = Math.max(to, layout.blocks.at(-1)?.to ?? to)
  for (const gap of layout.gaps) end = Math.max(end, gap.to, gap.right)
  for (const range of layout.cursorRanges) end = Math.max(end, range.to)
  for (const range of layout.protected) end = Math.max(end, range.to)
  return end
}

function sameBlock(a: Block | null, b: Block | null): boolean {
  return a === b || !!(a && b && a.from === b.from && a.to === b.to && a.contentFrom === b.contentFrom
    && a.heading === b.heading && a.prose === b.prose)
}

function updateLayout(state: EditorState, value?: IncrementalLayout, changes?: ChangeDesc): IncrementalLayout {
  const nodes = topBlocks(state)
  const protectedRanges = protection(state, nodes, value, changes)
  const { front, math } = protectedRanges
  const edited = !!changes && !changes.empty
  let changedFrom = state.doc.length + 1
  if (edited) changes.iterChangedRanges(from => { changedFrom = Math.min(changedFrom, from) })
  const mappedParts = value?.parts.map(part => {
    const mapped = edited && part.end >= changedFrom ? {
      ...part, from: changes.mapPos(part.from, -1), to: changes.mapPos(part.to, 1), parent: part.parent < 0 ? -1 : changes.mapPos(part.parent, -1),
      previous: part.previous && mapBlock(part.previous, changes), layout: mapLayout(part.layout, changes),
      touchFrom: changes.mapPos(part.touchFrom, -1), touchTo: changes.mapPos(part.touchTo, 1), end: changes.mapPos(part.end, 1),
    } : part
    return { part: mapped, original: part.layout,
      touched: edited && part.touchTo >= changedFrom && changes.touchesRange(part.touchFrom, part.touchTo) }
  }) ?? []
  const keyOf = (from: number, to: number, name: string, parent: number) => `${from}:${to}:${name}:${parent}`
  const old = new Map(mappedParts.map(({ part }, index) => [keyOf(part.from, part.to, part.name, part.parent), mappedParts[index]]))
  const parts: LayoutPart[] = []
  const retained = new Set<Layout>()
  const rebuilt: Layout[] = []
  let previous: Block | null = null
  let hasBlocks = false
  // 一个部分：顶层块、容器里的一块，或引用末尾的空 `>` 行。块边界、所在容器、上一块都没变，
  // 改动也没碰到它，就原样沿用；否则只重排这一块。
  const add = (from: number, to: number, name: string, parent: number, last: Block | null, leading: boolean,
    skipped: boolean, options: LayoutOptions, touchFrom: number): Layout => {
    const found = old.get(keyOf(from, to, name, parent))
    const part = found?.part
    const wrapped = name === 'Table' && hasBlockWrapper(state, from)
    const layout = part && !found.touched && part.skipped === skipped && part.wrapped === wrapped && part.leading === leading
      && (parent !== -1 || sameBlock(part.layout.blocks[0] ?? null,
        options.nodes?.length && !skipped ? layoutBlock(state, options.nodes[0]) : null))
      && sameBlock(part.previous, last) && !!value?.protection.front === !!front
      ? part.layout : buildLayout(state, { ...options, leading, previous: last, protection: protectedRanges })
    const kept = layout === part?.layout
    if (kept) retained.add(layout)
    else rebuilt.push(layout)
    const head = layout.own ?? layout.blocks[0]
    // 空引用、空列表段可能还属于这个语法节点，即使正文已经在前一行结束。
    const touchTo = head ? Math.min(state.doc.length, Math.max(to, head.contentFrom, head.to + 1)) : to
    parts.push({ from, to, name, parent, previous: last, skipped, wrapped, leading, layout, touchFrom, touchTo,
      end: kept ? part.end : Math.max(touchTo, layoutEnd(layout, to)) })
    return layout
  }
  // 容器里的块各自成一部分，顺序和全量排版一致；在长列表、长引用里打字只重排碰到的几块。
  const visit = (container: SyntaxNode, block: Block, quoted: boolean): void => {
    const start = state.doc.lineAt(container.from).from
    let last: Block | null = null
    let leading = true
    for (let child = container.firstChild; child; child = child.nextSibling) {
      if (CONTAINER_MARKS.has(child.name) || blankQuote(child)) continue
      if (overlapsMath(math, child)) {
        last = null
        leading = false
        continue
      }
      const scope = { container, quoted, leading }
      const layout = add(child.from, child.to, child.name, container.from, last, leading, false,
        { nodes: [child], scope }, last?.to ?? (leading ? start : child.from))
      leading = false
      last = layout.own!
      if (CONTAINERS.has(child.name)) visit(child, last, quoted || container.name === 'Blockquote')
    }
    if (last && container.name === 'Blockquote') {
      add(container.from, block.to, '>', container.from, last, false, false, { scope: { container, quoted, leading: false, close: true } }, last.to)
    }
  }
  // 只比较块边界；行内语法变化不影响段距，后台解析新增的块照常进入这里。
  for (const [index, node] of nodes.entries()) {
    const skipped = !!(front && node.from < front.to) || overlapsMath(math, node)
      || node.name === 'LinkReference'
    const layout = add(node.from, node.to, node.name, -1, previous, parts.length === 0, skipped,
      { nodes: [node], tail: false, empty: !hasBlocks, flat: true }, previous?.to ?? (index === 0 ? 0 : node.from))
    hasBlocks ||= layout.blocks.length > 0
    const block = layout.blocks.at(-1)
    if (block && CONTAINERS.has(node.name)) visit(node, block, false)
    previous = block ?? (skipped ? null : previous)
  }
  add(state.doc.length, state.doc.length, '', -1, previous, parts.length === 0, false,
    { nodes: [], tail: true, empty: !hasBlocks }, previous?.to ?? (parts.length === 0 ? 0 : state.doc.length))
  const layouts = parts.map(part => part.layout)
  const removed = mappedParts.filter(item => !retained.has(item.part.layout))
  const update = (key: 'decorations' | 'atomic'): DecorationSet => {
    const add: Range<Decoration>[] = []
    for (const layout of rebuilt) {
      for (let cursor = layout[key].iter(); cursor.value; cursor.next()) add.push(cursor.value.range(cursor.from, cursor.to))
    }
    if (!value) return Decoration.set(add, true)
    const mapped = changes ? value[key].map(changes) : value[key]
    const discard = new Set<Decoration>()
    let from = state.doc.length, to = 0
    for (const { part, original } of removed) {
      if (original[key].size === 0) continue
      for (let cursor = original[key].iter(); cursor.value; cursor.next()) discard.add(cursor.value)
      from = Math.min(from, part.touchFrom, part.from)
      to = Math.max(to, part.end)
    }
    return !discard.size && !add.length ? mapped : mapped.update({
      filterFrom: from, filterTo: Math.max(from, to), filter: (_from, _to, deco) => !discard.has(deco), add, sort: true,
    })
  }
  return {
    decorations: update('decorations'), atomic: update('atomic'),
    blocks: layouts.flatMap(layout => layout.blocks), gaps: layouts.flatMap(layout => layout.gaps),
    cursorRanges: layouts.flatMap(layout => layout.cursorRanges),
    protected: [...(front ? [front] : []), ...math], parts, protection: protectedRanges,
  }
}

const paragraphLayoutField = StateField.define<IncrementalLayout>({
  create: state => updateLayout(state),
  update(value, tr) {
    // 刷新效果本身不改变排版；只处理文档变更或尚未纳入缓存的解析结果。
    return tr.docChanged || syntaxTree(tr.state) !== value.protection.tree
      || tr.state.facet(EditorView.blockWrappers) !== tr.startState.facet(EditorView.blockWrappers)
      ? updateLayout(tr.state, value, tr.changes) : value
  },
  provide: field => EditorView.decorations.from(field, value => value.decorations),
})

/**
 * 严格包含 pos 的隐藏区间（块间分隔，及与之相连的标题 `#`），没有返回 null。
 * 其他模块要越过块间分隔时按它取两端，不自己数空行：几个空行算分隔、几个起算空段只在这里定。
 */
export function hiddenRangeAt(state: EditorState, pos: number): { from: number; to: number } | null {
  const ranges = state.field(paragraphLayoutField, false)?.cursorRanges
  if (!ranges) return null
  const range = ranges[firstEndingAtOrAfter(ranges, pos + 1)]
  return range && pos > range.from ? range : null
}

// 分隔装饰只覆盖到隐藏行末尾，下一行的容器前缀只参与导航。
export function inParagraphSeparator(state: EditorState, pos: number): boolean {
  const gaps = state.field(paragraphLayoutField, false)?.gaps
  return !!gaps && gaps[firstEndingAtOrAfter(gaps, pos)]?.from < pos
}

// atomicRanges 管方向键；这里只修正直接交互产生的单光标落点。
// 程序定位、历史恢复和多选区的精确位置由调用方负责，不能按主光标猜方向。
const visibleSelection = EditorState.transactionFilter.of(tr => {
  if (!tr.selection && !tr.docChanged) return tr
  const event = tr.annotation(Transaction.userEvent)
  if (!(event === 'select' || event === 'select.pointer' || event === 'input.type'
    || event === 'input.paste' || event === 'input.drop' || tr.isUserEvent('delete'))
    || tr.startState.selection.ranges.length !== 1 || tr.newSelection.ranges.length !== 1) return tr
  let changed = false
  const ranges = tr.newSelection.ranges.map(range => {
    if (!range.empty) return range
    const gap = hiddenRangeAt(tr.state, range.head)
    if (!gap) return range
    changed = true
    if (!tr.docChanged) {
      // 分隔画在上一段的行尾，End、点击行尾右侧都会落进来；按落点所在的视觉行取边界，
      // 不按移动方向猜，否则 End 会把光标送到下一段。隐藏的 # 则属于标题那一行。
      const sameLine = inParagraphSeparator(tr.state, range.head)
      return relocateCursor(range, sameLine ? gap.from : gap.to, sameLine ? -1 : 1)
    }
    const previous = tr.changes.mapPos(tr.startState.selection.main.head)
    // 编辑后的落点没有视觉行可依，沿编辑方向；删除会把旧光标映到新落点，
    // 两者相等时仍须保留退格的向后方向。
    const backward = range.head < previous || (range.head === previous && tr.isUserEvent('delete.backward'))
    return EditorSelection.cursor(backward ? gap.from : gap.to, backward ? -1 : 1)
  })
  return changed ? [tr, { sequential: true, selection: EditorSelection.create(ranges, tr.newSelection.mainIndex) }] : tr
})

/**
 * 紧跟正文敲出的空列表项（`测试\n1. `）：CommonMark 不让它打断段落，语法树仍是
 * Paragraph，但渲染层和列表输入都把它当列表（见 list-model 的 isActiveOrderedListLine），
 * 回车要交给列表续号，不能当正文新起一段。
 */
function emptyListLine(state: EditorState, pos: number): boolean {
  const parsed = parseListLine(state.doc.lineAt(pos).text)
  return !!parsed && parsed.isEmpty && !parsed.box
}

function prosePosition(state: EditorState, pos: number): boolean {
  const { blocks, protected: protectedRanges } = state.field(paragraphLayoutField)
  if (protectedRanges.some(range => pos >= range.from && pos < range.to)) return false
  // 退出列表留下的可编辑空段也按正文换段。
  const blank = state.doc.lineAt(pos)
  if (blank.length === 0) {
    let visible = false
    state.field(paragraphLayoutField).decorations.between(blank.from, blank.from, (from, _to, value) => {
      if (from === blank.from && value.spec.class?.includes('cm-md-flow-paragraph')) visible = true
    })
    if (visible) return true
  }
  const index = firstEndingAtOrAfter(blocks, pos)
  const block = blocks[index]
  if (block && pos >= block.from) return block.prose && !emptyListLine(state, pos)
  if (state.doc.lineAt(pos).text.trim() !== '') return false
  // 空行只有在普通正文之间或文末才接管；代码块、列表、引用里的 Enter 沿用已有行为。
  const before = blocks[index - 1]
  const after = block
  return (!before || before.prose) && (!after || after.prose)
    && (!before || /^[\s]*$/.test(state.doc.sliceString(before.to, pos)))
    && (!after || /^[\s]*$/.test(state.doc.sliceString(pos, after.from)))
}

// 同一段里，上一行末尾和续行正文开头是同一个拆分点。
// 只替换软换行和续行前缀。已有分隔、硬换行、列表项仍由各自的命令处理。
function softBreakAt(state: EditorState, pos: number) {
  const line = state.doc.lineAt(pos)
  const number = pos === line.to ? line.number + 1 : line.number
  if (number <= 1 || number > state.doc.lines) return null
  const next = state.doc.line(number)
  const prefix = QUOTE_PREFIX_RE.exec(next.text)?.[0] ?? ''
  const to = next.from + prefix.length
  if (pos !== line.to && pos !== to) return null

  const from = next.from - 1
  if (hiddenRangeAt(state, next.from) || state.field(paragraphLayoutField).protected
    .some(range => from >= range.from && from < range.to)) return null
  let node: SyntaxNode | null = syntaxTree(state).resolveInner(from, -1)
  while (node && node.name !== 'Paragraph') {
    if (node.name === 'HardBreak') return null
    node = node.parent
  }
  if (!node || node.to <= to) return null
  if (node.parent?.name === 'Document' && !prefix) return { from, to, insert: '\n\n' }
  if (node.parent?.name !== 'Blockquote') return null

  // 懒续行可以省掉部分或全部引用标记，拆开后要保留原段的引用层级。
  const first = QUOTE_PREFIX_RE.exec(state.doc.lineAt(node.from).text)?.[0] ?? ''
  const lead = countQuotes(first) > countQuotes(prefix) ? first : prefix
  if (!lead) return null
  return { from, to, insert: `\n${lead.trimEnd()}\n${lead}` }
}

function newParagraph(view: EditorView): boolean {
  const { state } = view
  const range = state.selection.main
  if (view.composing || state.readOnly || state.selection.ranges.length !== 1) return false
  const split = range.empty && softBreakAt(state, range.head)
  if (split) {
    view.dispatch({
      changes: split, selection: { anchor: split.from + split.insert.length },
      userEvent: 'input', scrollIntoView: true,
    })
    return true
  }
  if (!prosePosition(state, range.from) || !prosePosition(state, range.to)) return false
  const heading = range.empty && state.field(paragraphLayoutField).blocks.find(block =>
    block.heading && range.head === block.contentFrom)
  view.dispatch(state.update({
    changes: { from: heading ? heading.from : range.from, to: heading ? heading.from : range.to, insert: '\n\n' },
    selection: { anchor: range.from + 2 }, userEvent: 'input', scrollIntoView: true,
  }))
  return true
}

function headingBackspace(view: EditorView): boolean {
  const { state } = view
  const range = state.selection.main
  if (view.composing || state.readOnly || !range.empty || state.selection.ranges.length !== 1) return false
  const heading = state.field(paragraphLayoutField).blocks.find(block =>
    block.heading && block.contentFrom > block.from && range.head >= block.from && range.head <= block.contentFrom)
  if (!heading) return false
  // 标题开头先退成正文，再按一次才合并上一段，不能逐个删看不见的 #。
  view.dispatch({
    changes: { from: heading.from, to: heading.contentFrom },
    selection: { anchor: heading.from }, userEvent: 'delete.backward', scrollIntoView: true,
  })
  return true
}

/**
 * 段首退格：光标停在隐藏分隔的末端时，整段分隔连同下一行被藏起来的 `>`、缩进一起删掉，和上一段合并。
 * 引用里不能交给 Markdown 的默认退格：它先删 `> `，把这一段踢出引用。
 */
function separatorBackspace(view: EditorView): boolean {
  const { state } = view
  const range = state.selection.main
  if (view.composing || state.readOnly || !range.empty || state.selection.ranges.length !== 1) return false
  const { gaps } = state.field(paragraphLayoutField)
  const gap = gaps[firstEndingAtOrAfter(gaps, range.head, gap => gap.right)]
  if (gap?.right !== range.head || !/^\n[ \t>\n]*$/.test(state.doc.sliceString(gap.from, gap.right))) return false
  view.dispatch({
    changes: { from: gap.from, to: gap.right },
    selection: { anchor: gap.from }, userEvent: 'delete.backward', scrollIntoView: true,
  })
  return true
}

function joinHeadingForward(view: EditorView): boolean {
  const { state } = view
  const range = state.selection.main
  if (view.composing || state.readOnly || !range.empty || state.selection.ranges.length !== 1) return false
  const { blocks, gaps } = state.field(paragraphLayoutField)
  const previous = firstEndingAtOrAfter(blocks, range.head)
  const next = blocks[previous + 1]
  if (blocks[previous]?.to !== range.head || !blocks[previous].prose || !next?.heading || next.contentFrom === next.from) return false
  const gap = gaps[firstEndingAtOrAfter(gaps, range.head + 1)]
  const adjacent = state.doc.sliceString(range.head, next.from) === '\n'
    || gap?.from === range.head && gap.right === next.from
  if (!adjacent) return false
  // 向前合并时下一标题变成当前段的一部分，不把不可见的 ### 混进正文。
  view.dispatch({
    changes: { from: range.head, to: next.contentFrom },
    selection: { anchor: range.head }, userEvent: 'delete.forward', scrollIntoView: true,
  })
  return true
}

// moveVertically 落进隐藏区间时按移动方向整段跳过：下移越过行尾会跳到下一段，
// 上移到标题行首会退回上一段，中间那一行被整个略过；跳过之后的光标还丢了目标列。
// 落点停在区间端点上时自己落位：区间另一端单独占着起点与落点之间的那一行，就落到那一端。
function visibleVertical(view: EditorView, range: SelectionRange, forward: boolean,
  next = view.moveVertically(range, forward)): SelectionRange | null {
  const { cursorRanges } = view.state.field(paragraphLayoutField)
  const item = cursorRanges[firstEndingAtOrAfter(cursorRanges, next.head + (forward ? 0 : 1))]
  if (!item || next.head !== (forward ? item.to : item.from)) {
    // 其它扩展的原子区间也会吞掉目标列。原地不动仍交给默认命令处理文首、文末。
    if (next.goalColumn !== undefined || next.head === range.head) return null
    return EditorSelection.cursor(next.head, next.assoc, next.bidiLevel ?? undefined, verticalGoal(view, range, forward ? 1 : -1))
  }
  const start = view.coordsAtPos(range.head, range.assoc || 1)
  const landed = view.coordsAtPos(next.head, forward ? 1 : -1)
  const skipped = view.coordsAtPos(forward ? item.from : item.to, forward ? -1 : 1)
  // 只有隐藏 # 的标题，区间两端在同一行，不算跳过。
  const between = !!(start && landed && skipped) && (forward
    ? skipped.top >= start.bottom && skipped.bottom <= landed.top
    : skipped.bottom <= start.top && skipped.top >= landed.bottom)
  // 目标列按 moveVertically 的算法记下，连续移动才不会往行首漂。
  const goal = next.goalColumn ?? verticalGoal(view, range, forward ? 1 : -1)
  return between
    ? EditorSelection.cursor(forward ? item.from : item.to, forward ? -1 : 1, undefined, goal)
    : EditorSelection.cursor(next.head, next.assoc, undefined, goal)
}

/** 按段落排版看得见的行上下移动：表格等自带上下键的扩展也用它，空段才不会被跳过。 */
export function moveVerticallyVisible(view: EditorView, range: SelectionRange, forward: boolean): SelectionRange {
  const next = view.moveVertically(range, forward)
  return visibleVertical(view, range, forward, next) ?? next
}

function moveLine(view: EditorView, forward: boolean): boolean {
  const { state } = view
  const range = state.selection.main
  if (!range.empty || state.selection.ranges.length !== 1) return false
  const moved = visibleVertical(view, range, forward)
  // 没经过隐藏区间，交回默认按键和其他扩展处理。
  if (!moved) return false
  // 要传 EditorSelection：单个 SelectionRange 会被当成 {anchor, head}，关联方向和目标列都丢掉。
  view.dispatch({ selection: EditorSelection.create([moved]), scrollIntoView: true, userEvent: 'select' })
  return true
}

// 点击行尾右侧时，鼠标选区把隐藏区间里的落点推到较近的一端；分隔只有一个换行宽时
// 两端一样近，会推到下一段。单击落在上一段这一行时，起点直接定在上一段行尾。
const lineEndClick = EditorView.mouseSelectionStyle.of((view, event) => {
  if (event.button !== 0 || event.detail !== 1 || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return null
  const start = view.posAndSideAtCoords({ x: event.clientX, y: event.clientY }, false)
  const gaps = view.state.field(paragraphLayoutField).gaps
  const gap = gaps[firstEndingAtOrAfter(gaps, start.pos + 1, gap => gap.right)]
  if (!gap || start.pos <= gap.from) return null
  let { from, to, right } = gap
  const left = start.pos <= to
  let anchor = left ? from : right
  return {
    update(update) {
      if (!update.docChanged) return
      from = update.changes.mapPos(from, -1)
      to = update.changes.mapPos(to, 1)
      right = update.changes.mapPos(right, 1)
      anchor = left ? from : right
    },
    get(current) {
      const { pos } = view.posAndSideAtCoords({ x: current.clientX, y: current.clientY }, false)
      const sameLine = anchor === from ? pos >= from && pos <= to : pos > to && pos <= right
      return EditorSelection.create([sameLine
        ? EditorSelection.cursor(anchor, anchor === from ? -1 : 1)
        : EditorSelection.range(anchor, pos)])
    },
  }
})

export const paragraphLayout: Extension = [
  paragraphLayoutField,
  lineEndClick,
  EditorView.atomicRanges.of(view => view.state.field(paragraphLayoutField).atomic),
  visibleSelection,
  Prec.high(keymap.of([
    { key: 'Enter', run: newParagraph },
    { key: 'Backspace', run: headingBackspace },
    { key: 'Backspace', run: separatorBackspace },
    { key: 'Delete', run: joinHeadingForward },
    { key: 'ArrowDown', run: view => moveLine(view, true) },
    { key: 'ArrowUp', run: view => moveLine(view, false) },
  ])),
]
