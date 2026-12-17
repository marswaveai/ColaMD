// 段落分隔只参与排版，不改源码。真正的空段落仍有正常行高。
// 跨行替换必须由 StateField 提供；光标同时把这些区间当作原子，避免盲打。
import { EditorSelection, EditorState, Prec, RangeSet, RangeValue, StateField, Transaction, type ChangeDesc, type Extension, type Range, type SelectionRange, type Text } from '@codemirror/state'
import { Decoration, EditorView, WidgetType, keymap, type BlockWrapper, type DecorationSet } from '@codemirror/view'
import { syntaxTree, syntaxTreeAvailable } from '@codemirror/language'
import type { SyntaxNode, Tree } from '@lezer/common'
import { excludedRanges, frontmatterRange, scanMath, type Excluded } from './math-scan'
import { relocateCursor, verticalGoal } from './vertical-cursor'
import { countQuotes, isDeeperEmptyQuote, lineTextOffset, parseListLine, QUOTE_PREFIX_RE, structuralPrefixLength } from './list-model'
import { quoteLineAttributes } from './live-preview'

interface Block {
  from: number
  to: number
  contentFrom: number
  heading: number
  prose: boolean
}
interface Gap { from: number; to: number; right: number }

// 排版结果都放进 RangeSet：编辑时整份按改动平移，只换掉改动附近的几块，查询也不用从头扫。
/** 顶层块，范围是 [from, to]；标题隐藏的 `#` 是 from 起的 content 个字符。 */
class BlockMark extends RangeValue {
  constructor(readonly content: number, readonly heading: number, readonly prose: boolean) { super() }
  eq(other: RangeValue): boolean {
    return other instanceof BlockMark && other.content === this.content && other.heading === this.heading && other.prose === this.prose
  }
}
/** 块间分隔，范围是 [from, right]；隐藏的换行是 from 起的 hidden 个字符，right 还越过下一行被藏起来的前缀。 */
class GapMark extends RangeValue {
  constructor(readonly hidden: number) { super() }
  eq(other: RangeValue): boolean { return other instanceof GapMark && other.hidden === this.hidden }
}
interface Layout {
  decorations: DecorationSet
  // 光标的隐藏区间：块间分隔，及与之相连的标题 `#`。
  atomic: DecorationSet
  gaps: RangeSet<GapMark>
  blocks: RangeSet<BlockMark>
  protected: { from: number; to: number }[]
}
interface LayoutValue extends Layout {
  protection: Protection
}
const hiddenMark = Decoration.replace({})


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
  constructor(readonly heading: number, readonly quote: { className: string; style: string } | null = null) { super() }
  eq(other: BlockSpace): boolean {
    return other.heading === this.heading && other.quote?.className === this.quote?.className && other.quote?.style === this.quote?.style
  }
  toDOM(): HTMLElement {
    const space = document.createElement('div')
    // 引用里的留白带着和引用行相同的竖线、底色和嵌套几何，否则竖线在块之间断开或错位。
    space.className = 'cm-md-block-space' + (this.heading ? ` cm-md-after-heading${this.heading}` : '')
      + (this.quote ? ` ${this.quote.className}` : '')
    if (this.quote) space.setAttribute('style', this.quote.style)
    space.setAttribute('aria-hidden', 'true')
    return space
  }
}

/** 块所在的最内层引用的行样式；不在引用里时为 null。 */
function spaceQuote(state: EditorState, block: SyntaxNode): { className: string; style: string } | null {
  for (let parent = block.parent; parent; parent = parent.parent) {
    if (parent.name === 'Blockquote') {
      const { className, style, spaceClass } = quoteLineAttributes(state, parent)
      return { className: [className, spaceClass].filter(Boolean).join(' '), style }
    }
  }
  return null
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

// 各数组按源码位置排列。找第一个终点 >= pos 的区间，调用方决定端点是否包含。
function firstEndingAtOrAfter<T extends { to: number }>(ranges: readonly T[], pos: number): number {
  let lo = 0, hi = ranges.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (ranges[mid].to < pos) lo = mid + 1
    else hi = mid
  }
  return lo
}

function overlapsMath(math: Protection['math'], node: SyntaxNode): boolean {
  const range = math[firstEndingAtOrAfter(math, node.from + 1)]
  return !!range && range.from < node.to
}

// 只在块边界未变、无公式、不在块公式里的块内部替换字母数字时映射，避免改变定界符与代码排除区。
function canMapProtection(state: EditorState, old: Protection, changes: ChangeDesc): boolean {
  const tree = syntaxTree(state)
  let safe = !changes.empty
  changes.iterChangedRanges((from, to, next, end) => {
    if (!safe) return
    const before = old.tree.topNode.childBefore(from), after = tree.topNode.childBefore(next)
    safe = !!before && !!after && from > before.from && to < before.to && after.name === before.name
      && after.from === changes.mapPos(before.from, -1) && after.to === changes.mapPos(before.to, 1)
      && !/[$\\]/.test(old.doc.sliceString(before.from, before.to))
      && !overlapsMath(old.math, before)
      && /^[\p{L}\p{N}]*$/u.test(old.doc.sliceString(from, to) + state.doc.sliceString(next, end))
  })
  return safe
}

/** 属性区和块公式不参与正文排版。第二项表示这些区间只是跟着改动平移，排版可以只重排改动附近。 */
function protection(state: EditorState, old?: Protection, changes?: ChangeDesc): [Protection, boolean] {
  const doc = state.doc, tree = syntaxTree(state)
  if (old?.doc === doc && old.tree === tree) return [old, true]
  let text: string | undefined
  const source = (): string => text ??= doc.toString()
  const front = doc.sliceString(0, 3) !== '---' ? null
    : old?.front && changes && !changes.touchesRange(0, old.front.to)
      ? { from: 0, to: changes.mapPos(old.front.to, 1) } : frontmatterRange(source())
  const finish = (math: ReturnType<typeof scanMath>, hasMath: boolean): Protection => ({
    get text() { return source() }, front, math, hasMath, tree, doc,
  })
  const sameFront = !!old && !!changes && (front ? !!old.front && front.to === changes.mapPos(old.front.to, 1) : !old.front)
  if (old && !old.hasMath && changes) {
    let insertedMath = false
    changes.iterChangedRanges((_from, _to, from, to) => { insertedMath ||= /[$\\]/.test(doc.sliceString(from, to)) })
    if (!insertedMath) return [finish([], false), sameFront]
  }
  if (old && changes && sameFront && canMapProtection(state, old, changes)) {
    return [finish(old.math.map(range => ({ ...range,
      from: changes.mapPos(range.from, -1), to: changes.mapPos(range.to, 1),
    })), old.hasMath), true]
  }
  const hasMath = /[$\\]/.test(source())
  const excluded = !hasMath ? [] : [...(front ? [front] : []), ...topBlocks(state).flatMap(node => {
    const tree = node.tree ?? node.toTree()
    let ranges = codeRanges.get(tree)
    if (!ranges) { ranges = excludedRanges('', tree); codeRanges.set(tree, ranges) }
    return ranges.map(range => ({ from: node.from + range.from, to: node.from + range.to }))
  })]
  const math = hasMath ? scanMath(source(), excluded).filter(range => range.block) : []
  // 重新扫出来的公式区间和原来的一样，排版照样只重排改动附近。
  const same = sameFront && old!.math.length === math.length && math.every((range, index) =>
    range.from === changes!.mapPos(old!.math[index].from, -1) && range.to === changes!.mapPos(old!.math[index].to, 1))
  return [finish(math, hasMath), same]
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

/** BlockWrapper 是非 point 区间，RangeSet.eq 的跨度游标会跳过它。 */
export function sameBlockWrappers(before: RangeSet<BlockWrapper>, after: RangeSet<BlockWrapper>): boolean {
  if (before === after) return true
  const left = before.iter(), right = after.iter()
  while (left.value && right.value) {
    if (left.from !== right.from || left.to !== right.to || !left.value.eq(right.value)) return false
    left.next()
    right.next()
  }
  return left.value === right.value
}

function blockWrappersChanged(tr: Transaction): boolean {
  const before = tr.startState.facet(EditorView.blockWrappers)
  const after = tr.state.facet(EditorView.blockWrappers)
  if (!tr.docChanged && before === after) return false
  const concrete = (sets: typeof before): RangeSet<BlockWrapper>[] =>
    sets.filter((set): set is RangeSet<BlockWrapper> => typeof set !== 'function')
  const old = concrete(before), next = concrete(after)
  return old.length !== next.length || old.some((set, index) => !sameBlockWrappers(set.map(tr.changes), next[index]))
}

/**
 * 一段要重排的范围：container（顶层为 null）里连续的几块 nodes 整块重排，next 只重排它和前一块之间的分隔。
 * previous、leading 是 nodes 前面的排版上下文。
 */
interface Plan {
  container: SyntaxNode | null
  quoted: boolean
  previous: Block | null
  leading: boolean
  nodes: SyntaxNode[]
  next: SyntaxNode | null
  // 顶层排到文末时排文末的空段；empty 表示 nodes 前面没有块。
  tail: boolean
  empty: boolean
}
interface Ranges {
  decorations: Range<Decoration>[]
  atomic: Range<Decoration>[]
  gaps: Range<GapMark>[]
  blocks: Range<BlockMark>[]
}

/** 容器里参与排版的子节点：引用、列表的标记不算块，只有 `>` 的嵌套引用和空行一样。 */
const relevant = (node: SyntaxNode): boolean => !CONTAINER_MARKS.has(node.name) && !blankQuote(node)

function layoutRanges(state: EditorState, protectedRanges: Protection, plan: Plan): Ranges {
  const { front, math } = protectedRanges
  const decorations: { from: number; to: number; value: Decoration }[] = []
  const gaps: Gap[] = []
  const blocks: Block[] = []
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
        gaps.push({ from, to, right: to + 1 + (next ? structuralPrefixLength(state.doc, syntaxTree(state), next) : 0) })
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
          value: Decoration.widget({ widget: new BlockSpace(emptyParagraph ? 0 : last.heading, inQuote ? spaceQuote(state, child) : null), block: child.name !== 'Table' || hasBlockWrapper(state, child.from), side: -1 }),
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
    const prefix = structuralPrefixLength(state.doc, syntaxTree(state), line)
    if (gap && gap.right === line.from && prefix) gap.right = line.from + prefix
  }
  if (plan.container) {
    const { container, quoted } = plan
    let last = plan.previous
    let leading = plan.leading
    for (const child of plan.nodes) {
      if (!relevant(child)) continue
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
    if (plan.next && !overlapsMath(math, plan.next)) step(container, quoted, plan.next, last, leading)
  } else {
    let previous = plan.previous
    // deep 为假时只排这一块和前一块之间的分隔，它内部的排版没变。
    const top = (node: SyntaxNode, deep: boolean): void => {
      // 属性区不参与正文排版；块公式可能横跨多个 Paragraph 节点，不能拆它内部的空行。
      if ((front && node.from < front.to) || overlapsMath(math, node) || node.name === 'LinkReference') {
        previous = null
        return
      }
      const block = layoutBlock(state, node)
      const first = state.doc.lineAt(block.from)
      blocks.push(block)
      if (!previous && !front && plan.leading && node === (plan.nodes[0] ?? plan.next) && /^[ \t\n]*$/.test(state.doc.sliceString(0, block.from))) {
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
      if (deep && CONTAINERS.has(node.name)) inner(node, false)
      previous = block
    }
    for (const node of plan.nodes) top(node, true)
    if (plan.next) top(plan.next, false)
    // 文末保留可输入的空段落。一次 Enter 插入两个换行，屏幕上只新增一段。
    else if (plan.tail && previous) {
      const tail = state.doc.sliceString(previous.to)
      // 空行里可以有空格、制表符：列表项续段里回车新起的一段，光标那行带着缩进。
      if (/^(?:\n[ \t]*){2,}$/.test(tail)) {
        separator(state.doc.lineAt(previous.to).number, state.doc.lines, { heading: previous.heading, tail: true })
      }
    } else if (plan.tail && plan.empty && blocks.length === 0 && /^\n+$/.test(protectedRanges.text)) {
      separator(1, state.doc.lines)
    }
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
    decorations: decorations.map(item => item.value.range(item.from, item.to)),
    atomic: cursorRanges.map(range => hiddenMark.range(range.from, range.to)),
    gaps: gaps.map(gap => new GapMark(gap.to - gap.from).range(gap.from, gap.right)),
    blocks: blocks.map(block => new BlockMark(block.contentFrom - block.from, block.heading, block.prose).range(block.from, block.to)),
  }
}

function fullPlan(state: EditorState): Plan {
  return { container: null, quoted: false, previous: null, leading: true, nodes: topBlocks(state), next: null, tail: true, empty: true }
}

function toLayout(ranges: Ranges, protectedRanges: Protection): LayoutValue {
  return {
    decorations: Decoration.set(ranges.decorations, true),
    atomic: Decoration.set(ranges.atomic, true),
    gaps: RangeSet.of(ranges.gaps, true),
    blocks: RangeSet.of(ranges.blocks, true),
    protected: [...(protectedRanges.front ? [protectedRanges.front] : []), ...protectedRanges.math],
    protection: protectedRanges,
  }
}

/** 整份重排。增量更新的结果必须和它一致。 */
function buildLayout(state: EditorState): LayoutValue {
  const [protectedRanges] = protection(state)
  return toLayout(layoutRanges(state, protectedRanges, fullPlan(state)), protectedRanges)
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
  // 只算 `#` 和一个分隔空格；多打的空格是标题正文里的字，光标能停进去、一次删一个。
  const marker = heading ? /^ {0,3}#{1,6}[ \t]/.exec(first.text) : null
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

/** 改动前后是同一个语法节点：类型、边界对得上，各层父节点也对得上。 */
function matchingNode(node: SyntaxNode, old: Tree, inverse: ChangeDesc): SyntaxNode | null {
  const from = inverse.mapPos(node.from, 1), to = inverse.mapPos(node.to, -1)
  let match: SyntaxNode | null = old.resolve(from, 1)
  while (match && !(match.from === from && match.to === to && match.name === node.name)) {
    if (match.from < from) return null
    match = match.parent
  }
  if (!match) return null
  let a = node.parent, b = match.parent
  while (a && b) {
    if (a.name !== b.name || inverse.mapPos(a.from, 1) !== b.from) return null
    a = a.parent
    b = b.parent
  }
  return !a && !b ? match : null
}

/** 块连同后面紧接的空行（引用里只剩 `>` 的行）：块内部的排版最远到这里，再往后一行决定它停在哪。 */
function extent(doc: Text, node: SyntaxNode): number {
  let line = doc.lineAt(Math.max(node.from, node.to - 1))
  while (line.number < doc.lines) {
    const next = doc.line(line.number + 1)
    if (!blankText(next.text)) break
    line = next
  }
  return line.to
}

/**
 * 只重排改动附近：在改动所在的那一层（改动落在一个容器内部时进到容器里），
 * 从改动前最后一块没被碰到的块之后，排到改动后第一块和原来一样的块为止，那一块只重排它前面的分隔。
 * 范围外的排版只跟着改动平移。[lower, upper] 里原有的排版全部换掉。
 */
function planWindow(state: EditorState, value: LayoutValue, changes: ChangeDesc, protectedRanges: Protection):
  { plan: Plan; lower: number; upper: number } | null {
  const tree = syntaxTree(state)
  const old = value.protection, inverse = changes.invertedDesc
  if (tree.length < state.doc.length || old.tree.length < old.doc.length || !syntaxTreeAvailable(state)) return null
  const { front, math } = protectedRanges
  let changedFrom = state.doc.length, changedTo = 0, oldFrom = old.doc.length, oldTo = 0
  changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    oldFrom = Math.min(oldFrom, fromA)
    oldTo = Math.max(oldTo, toA)
    changedFrom = Math.min(changedFrom, fromB)
    changedTo = Math.max(changedTo, toB)
  })
  // 解析器也可能在下一笔编辑时补齐树的首尾。边界变化要参与失效，即使那里没有文字改动。
  const first = tree.topNode.firstChild, last = tree.topNode.lastChild
  if (first && first.from < changedFrom && !matchingNode(first, old.tree, inverse)) {
    changedFrom = oldFrom = 0
  }
  if (last && last.from > changedTo && !matchingNode(last, old.tree, inverse)) {
    changedTo = state.doc.length
    oldTo = old.doc.length
  }
  // 改动前的块：自己和后面的空行在改动前后都没碰到改动，也还是同一个节点。后面那一行有没有字决定块停在哪，两头都量就不会漏。
  // 列表的块终点不含末尾只剩 `>` 的行，里面嵌套引用的排版会伸到块外，这种列表整块重排。
  const untouched = (node: SyntaxNode): boolean => {
    const end = extent(state.doc, node)
    if (end >= changedFrom) return false
    const match = matchingNode(node, old.tree, inverse)
    if (!match || extent(old.doc, match) >= oldFrom) return false
    if (!/^(?:BulletList|OrderedList|ListItem)$/.test(node.name)) return true
    let depth = 0
    for (let parent = node.parent; parent; parent = parent.parent) if (parent.name === 'Blockquote') depth++
    const tail = state.doc.sliceString(layoutBlock(state, node).to, end)
    return tail.split('\n').every(line => (line.match(/>/g)?.length ?? 0) <= depth)
  }
  const stableRight = (node: SyntaxNode): boolean => {
    const first = state.doc.lineAt(node.from)
    // 只剩容器标记的首行也可能被前一块当成空行。重排该块内部，才能重新合并共享的原子区间。
    if (first.from <= changedTo || blankText(first.text)) return false
    const match = matchingNode(node, old.tree, inverse)
    if (!match) return false
    const before = old.doc.lineAt(match.from)
    return before.from > oldTo && !blankText(before.text) && inverse.mapPos(first.from, 1) === before.from
  }
  const level = (container: SyntaxNode, quoted: boolean, top: boolean): { plan: Plan; lower: number; upper: number } | null => {
    const skipped = (node: SyntaxNode): boolean =>
      overlapsMath(math, node) || (top && ((!!front && node.from < front.to) || node.name === 'LinkReference'))
    let previous = container.childBefore(changedFrom)
    while (previous && (!relevant(previous) || !untouched(previous))) previous = previous.prevSibling
    const nodes: SyntaxNode[] = []
    let next = previous ? previous.nextSibling : container.firstChild
    for (; next; next = next.nextSibling) {
      if (relevant(next) && stableRight(next)) break
      nodes.push(next)
    }
    // 容器里的改动碰到了最后一块，容器的终点和它后面的分隔可能跟着变，交给上一层整块重排。
    if (!next && !top) return null
    const hit = nodes.filter(relevant)
    // 改动要在容器第一行的标记和缩进之后：上一层的分隔越过这段前缀，列表标记也决定整块按不按正文排。
    const head = hit.length === 1 ? state.doc.lineAt(hit[0].from) : null
    if (head && CONTAINERS.has(hit[0].name) && !skipped(hit[0])
      && changedFrom > head.from + /^[ \t>]*(?:(?:[-+*]|\d{1,9}[.)])[ \t]*)?/.exec(head.text)![0].length
      && matchingNode(hit[0], old.tree, inverse)) {
      // 顶层块记着是否按正文排；伪列表变成真列表时整块重排。
      const start = head.from
      let prose: boolean | undefined
      if (top) value.blocks.between(start, start, (from, _to, mark) => { if (from === start) { prose = mark.prose; return false } })
      if (!top || prose === layoutBlock(state, hit[0]).prose) {
        const inside = level(hit[0], top ? false : quoted || container.name === 'Blockquote', false)
        if (inside) return inside
      }
    }
    if (top && !previous && !next) return null
    const block = previous && !skipped(previous) ? layoutBlock(state, previous) : null
    const lower = block ? block.to : previous ? previous.to : top ? 0 : state.doc.lineAt(container.from).from + 1
    const first = value.blocks.iter()
    return {
      plan: {
        container: top ? null : container, quoted, previous: block, leading: !previous, nodes, next,
        tail: !next, empty: !(first.value && first.from < lower),
      },
      lower, upper: next ? state.doc.lineAt(next.from).from : state.doc.length,
    }
  }
  return level(tree.topNode, false, true)
}

function updateLayout(state: EditorState, value?: LayoutValue, changes?: ChangeDesc): LayoutValue {
  const [protectedRanges, kept] = protection(state, value?.protection, changes)
  const window = value && changes && !changes.empty && kept ? planWindow(state, value, changes, protectedRanges) : null
  if (!value || !changes || !window) return toLayout(layoutRanges(state, protectedRanges, fullPlan(state)), protectedRanges)
  const { lower, upper } = window
  const ranges = layoutRanges(state, protectedRanges, window.plan)
  const replace = <T extends RangeValue>(set: RangeSet<T>, add: Range<T>[]): RangeSet<T> => set.map(changes).update({
    add, sort: true, filterFrom: lower, filterTo: upper, filter: from => from < lower || from > upper,
  })
  return {
    decorations: replace(value.decorations, ranges.decorations), atomic: replace(value.atomic, ranges.atomic),
    gaps: replace(value.gaps, ranges.gaps), blocks: replace(value.blocks, ranges.blocks),
    protected: [...(protectedRanges.front ? [protectedRanges.front] : []), ...protectedRanges.math],
    protection: protectedRanges,
  }
}

const paragraphLayoutField = StateField.define<LayoutValue>({
  create: state => updateLayout(state),
  update(value, tr) {
    // 刷新效果本身不改变排版；只处理文档变更或尚未纳入缓存的解析结果。行包装变了整份重排。
    const wrappers = blockWrappersChanged(tr)
    if (!tr.docChanged && !wrappers && syntaxTree(tr.state) === value.protection.tree) return value
    return updateLayout(tr.state, value, wrappers ? undefined : tr.changes)
  },
  provide: field => EditorView.decorations.from(field, value => value.decorations),
})

/** set 里第一个碰到 [from, to] 且 test 返回值的区间，没有返回 undefined。 */
function findRange<T extends RangeValue, R>(set: RangeSet<T>, from: number, to: number,
  test: (from: number, to: number, value: T) => R | undefined): R | undefined {
  let found: R | undefined
  set.between(from, to, (a, b, value) => {
    found = test(a, b, value)
    if (found !== undefined) return false
  })
  return found
}
const blockOf = (from: number, to: number, mark: BlockMark): Block =>
  ({ from, to, contentFrom: from + mark.content, heading: mark.heading, prose: mark.prose })
const gapOf = (from: number, right: number, mark: GapMark): Gap => ({ from, to: from + mark.hidden, right })
/**
 * 严格包含 pos 的隐藏区间（块间分隔，及与之相连的标题 `#`），没有返回 null。
 * 其他模块要越过块间分隔时按它取两端，不自己数空行：几个空行算分隔、几个起算空段只在这里定。
 */
export function hiddenRangeAt(state: EditorState, pos: number): { from: number; to: number } | null {
  const range = state.field(paragraphLayoutField, false)?.atomic.iter(pos + 1)
  return range?.value && range.from < pos ? { from: range.from, to: range.to } : null
}

// 分隔装饰只覆盖到隐藏行末尾，下一行的容器前缀只参与导航。
export function inParagraphSeparator(state: EditorState, pos: number): boolean {
  const gap = state.field(paragraphLayoutField, false)?.gaps.iter(pos)
  return !!gap?.value && gap.from < pos && pos <= gap.from + gap.value.hidden
}

/** 包含 pos 的块公式（含两端定界符），没有返回 null。 */
export function blockMathAt(state: EditorState, pos: number): { from: number; to: number } | null {
  const math = state.field(paragraphLayoutField, false)?.protection.math
  if (!math?.length) return null
  const range = math[firstEndingAtOrAfter(math, pos)]
  return range && range.from <= pos ? range : null
}

/** Delete 等按键取下一条可见行的起点，分隔中藏着的源码行不算。 */
export function separatedLineAfter(state: EditorState, pos: number): number | undefined {
  const layout = state.field(paragraphLayoutField, false)
  if (!layout) return
  return findRange(layout.gaps, pos, pos, (from, _right, mark) =>
    from === pos ? from + mark.hidden + 1 : undefined)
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
  const block = findRange(blocks, pos, pos, blockOf)
  if (block) return block.prose && !emptyListLine(state, pos)
  let line = state.doc.lineAt(pos)
  if (line.text.trim() !== '') return false
  // 空行只有在普通正文之间或文末才接管；代码块、列表、引用里的 Enter 沿用已有行为。
  // 前一块只能结束在往前第一行有字的那一行；更早结束的，中间隔着不属于块的字。
  while (line.number > 1 && line.text.trim() === '') line = state.doc.line(line.number - 1)
  let before: Block | undefined
  blocks.between(line.from, pos, (from, to, mark) => { if (to < pos) before = blockOf(from, to, mark) })
  const first = blocks.iter()
  if (!before && first.value && first.to < pos) return false
  let after: Block | undefined
  for (const cursor = blocks.iter(pos); cursor.value; cursor.next()) {
    if (cursor.from > pos) { after = blockOf(cursor.from, cursor.to, cursor.value); break }
  }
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
  // 续行正文前的空白不产生缩进：光标在这段空白里也按行首断开，空白不带到新段落，否则会变成缩进代码。
  const after = next.from + prefix.length
  const to = next.from + lineTextOffset(next.text)
  if (pos !== line.to && (pos < after || pos > to)) return null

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
  const heading = range.empty && findRange(state.field(paragraphLayoutField).blocks, range.head, range.head,
    (from, to, mark) => mark.heading && range.head === from + mark.content ? blockOf(from, to, mark) : undefined)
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
  const heading = findRange(state.field(paragraphLayoutField).blocks, range.head, range.head, (from, to, mark) =>
    mark.heading && mark.content > 0 && range.head <= from + mark.content ? blockOf(from, to, mark) : undefined)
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
  const gap = findRange(state.field(paragraphLayoutField).gaps, range.head, range.head,
    (from, right, mark) => right === range.head ? gapOf(from, right, mark) : undefined)
  if (!gap || !/^\n[ \t>\n]*$/.test(state.doc.sliceString(gap.from, gap.right))) return false
  if (isDeeperEmptyQuote(state.doc, state.doc.lineAt(range.head).number)) return false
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
  const previous = findRange(blocks, range.head, range.head, (from, to, mark) => to === range.head ? blockOf(from, to, mark) : undefined)
  const cursor = blocks.iter(range.head + 1)
  const next = cursor.value ? blockOf(cursor.from, cursor.to, cursor.value) : undefined
  if (!previous?.prose || !next?.heading || next.contentFrom === next.from) return false
  const adjacent = state.doc.sliceString(range.head, next.from) === '\n'
    || !!findRange(gaps, range.head, range.head, (from, right) => from === range.head && right === next.from || undefined)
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
  const item = findRange(view.state.field(paragraphLayoutField).atomic, next.head, next.head,
    (from, to) => next.head === (forward ? to : from) ? { from, to } : undefined)
  if (!item) {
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
  const gap = findRange(view.state.field(paragraphLayoutField).gaps, start.pos, start.pos,
    (from, right, mark) => start.pos > from && start.pos < right ? gapOf(from, right, mark) : undefined)
  if (!gap) return null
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
