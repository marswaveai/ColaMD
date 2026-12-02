import { isolateHistory } from '@codemirror/commands'
import { DocInput, ensureSyntaxTree, language } from '@codemirror/language'
import type { ChangeSet, ChangeSpec, EditorState, Line, Text, TransactionSpec } from '@codemirror/state'
import { TreeFragment, type ChangedRange, type SyntaxNode, type Tree } from '@lezer/common'
import { footnoteNumbers } from './footnotes'
import { parseLinkDestination } from '../../shared/link-destination'
import { expandIndent, parseListLine, QUOTE_PREFIX_RE } from './list-model'
import { frontmatterRange, type Excluded, type MathRange } from './math-scan'
import { documentMath, mathRangeAt } from './document-math'
import { revealLinkEffect } from './link-reveal'

export type BlockType = 'paragraph' | 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6'
  | 'quote' | 'bulletList' | 'orderedList' | 'taskList' | 'codeBlock'

const LIST_TYPES = new Set<BlockType>(['bulletList', 'orderedList', 'taskList'])
const PROTECTED = new Set(['Table', 'HTMLBlock', 'CommentBlock', 'LinkReference'])
const CODE = new Set(['FencedCode', 'CodeBlock'])
const CONTENT = new Set(['Paragraph', 'Task', 'HorizontalRule', ...CODE])
const headingLevel = (name: string): number => Number(/^ATXHeading([1-6])$/.exec(name)?.[1] ?? 0)
const quotePrefix = (text: string): string => QUOTE_PREFIX_RE.exec(text)?.[0] ?? ''

interface BlockLine {
  line: Line
  content: SyntaxNode | null
  item: SyntaxNode | null
  quote: SyntaxNode | null
  list: {
    markerStart: number
    markerEnd: number
    spaceEnd: number
    markerWidth: number
    contentOffset: number
    box: string
    isEmpty: boolean
  } | null
  type: BlockType
  blank: boolean
  protection: 'table' | 'literal' | 'other' | null
}

function ancestors(node: SyntaxNode | null): SyntaxNode[] {
  const path: SyntaxNode[] = []
  for (; node; node = node.parent) path.push(node)
  return path
}

function listPrefix(line: Line, item: SyntaxNode | null): BlockLine['list'] {
  const mark = item?.getChild('ListMark')
  if (!mark || mark.from < line.from || mark.from >= line.to) return null
  const markerStart = mark.from - line.from
  const parsed = parseListLine(line.text)
  if (parsed?.markerStart === markerStart) return parsed
  const markEnd = mark.to - line.from
  const spaces = /^[ \t]*/.exec(line.text.slice(markEnd))![0]
  const task = item?.getChild('Task')?.getChild('TaskMarker')
  const box = task ? /^\[[ xX]\][ \t]*/.exec(line.text.slice(task.from - line.from))?.[0] ?? '' : ''
  const contentOffset = markEnd + spaces.length + box.length
  return {
    markerStart, markerEnd: markEnd, spaceEnd: markEnd + spaces.length, contentOffset, box,
    markerWidth: Math.max(markEnd - markerStart + 1, expandIndent(line.text.slice(markerStart, markEnd + spaces.length), markerStart)),
    isEmpty: !line.text.slice(contentOffset).trim(),
  }
}

function lineInfo(tree: Tree, line: Line): BlockLine {
  const prefix = quotePrefix(line.text)
  const start = line.from + prefix.length
  const path = ancestors(tree.resolve(line.to, -1))
  // Blank lines can sit between blocks of the same list item. At a line
  // boundary the preceding node can also end exactly where this line starts.
  const nodes = path.filter(node => node.to > line.from && node.from <= line.to)
  const content = nodes.find(node => CONTENT.has(node.name) || headingLevel(node.name)) ?? null
  const item = nodes.find(node => node.name === 'ListItem') ?? null
  const quote = nodes.find(node => node.name === 'Blockquote') ?? null
  const list = listPrefix(line, item)
  const level = content ? headingLevel(content.name) : 0
  const protectedNode = nodes.find(node => PROTECTED.has(node.name))
  const type: BlockType = content && CODE.has(content.name) ? 'codeBlock'
    : item ? item.getChild('Task') ? 'taskList' : item.parent?.name === 'OrderedList' ? 'orderedList' : 'bulletList'
      : quote ? 'quote' : level ? `h${level}` as BlockType : 'paragraph'
  return {
    line, content, item, quote, list, type,
    blank: start === line.to || !line.text.slice(prefix.length).trim(),
    protection: protectedNode ? protectedNode.name === 'Table' ? 'table' : 'other' : null,
  }
}

interface Protection {
  /** 属性区和独占成块的公式：整块是字面内容，链接、块命令都不认里面的结构。 */
  blocks: Excluded[]
  /** 再加上跨行的公式：块命令改行首、插入整块都会写进公式正文。 */
  lines: Excluded[]
}

const protectionCache = new WeakMap<readonly MathRange[], Protection>()

/** 块命令不拆的区间，按起点有序、互不重叠。公式区间和渲染用的是同一份（document-math.ts）。 */
function protectedRanges(state: EditorState): Protection {
  const math = documentMath(state)
  const cached = protectionCache.get(math)
  if (cached) return cached
  const front = state.doc.sliceString(0, 3) === '---' ? frontmatterRange(state.doc.toString()) : null
  const ranges: Excluded[] = front ? [front] : []
  const lines: Excluded[] = front ? [front] : []
  for (const range of math) {
    // A quote or list may carry a display-math block on prefixed lines.
    const first = state.doc.lineAt(range.from)
    const prefix = state.sliceDoc(first.from, range.from)
    const last = state.doc.lineAt(range.to)
    const bodyPrefix = prefix.slice(quotePrefix(prefix).length)
    const container = !bodyPrefix.trim() || !!parseListLine(prefix)
    const opening = state.sliceDoc(range.from, range.from + 2)
    const display = opening === '$$' || opening === '\\['
    if (range.block || (display && container && !state.sliceDoc(range.to, last.to).trim())) {
      ranges.push(range)
      lines.push(range)
    } else if (first.number !== last.number) {
      lines.push(range)
    }
  }
  const result = { blocks: ranges, lines }
  protectionCache.set(math, result)
  return result
}

/** 有序、互不重叠的区间里，第一个终点不早于 pos 的下标。 */
function firstEndingFrom(ranges: Excluded[], pos: number): number {
  let lo = 0
  let hi = ranges.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (ranges[mid].to < pos) lo = mid + 1
    else hi = mid
  }
  return lo
}

/**
 * 选区涉及的整行。inline 为真时给行内格式用：跨行公式只挡块命令，行内命令自己逐位置查公式，
 * 公式前后的文字照样能加粗。
 */
function selectedLines(state: EditorState, purpose: 'convert' | 'insert' | 'inline', tree?: Tree): BlockLine[] | null {
  const { from, to, head } = state.selection.main
  const insertion = purpose === 'insert'
  const start = state.doc.lineAt(insertion ? head : from)
  const end = state.doc.lineAt(insertion ? head : Math.max(from, to - 1))
  // The editor parses lazily. Never interpret an unparsed region as plain text.
  tree ??= ensureSyntaxTree(state, Math.min(state.doc.length, end.to + 1)) ?? undefined
  if (!tree) return null
  let first = start.number
  let last = end.number
  const firstInfo = lineInfo(tree, start)
  const lastInfo = lineInfo(tree, end)
  if (insertion) {
    if (lastInfo.content && lastInfo.content.to > end.to) {
      last = state.doc.lineAt(lastInfo.content.to).number
    }
  } else {
    if (firstInfo.content) first = state.doc.lineAt(firstInfo.content.from).number
    if (lastInfo.content) last = state.doc.lineAt(lastInfo.content.to).number
  }
  const protection = protectedRanges(state)
  const ranges = purpose === 'inline' ? protection.blocks : protection.lines
  // 区间有序：二分找到第一段，再随行往后推，长选区不用每行从头扫
  let next = firstEndingFrom(ranges, state.doc.line(first).from)
  const lines = []
  for (let n = first; n <= last; n++) {
    const info = lineInfo(tree, state.doc.line(n))
    while (next < ranges.length && ranges[next].to < info.line.from) next++
    if (next < ranges.length && ranges[next].from <= info.line.to) info.protection = 'literal'
    if (purpose !== 'inline' && info.protection) return null
    lines.push(info)
  }
  return lines
}

function uniformType(lines: BlockLine[]): BlockType | null {
  let type: BlockType | undefined
  let rule = false
  for (const info of lines) {
    if (isRule(info)) {
      rule = true
      continue
    }
    if (info.blank && !info.quote && !info.item && !info.content) continue
    if (type && type !== info.type) return null
    type = info.type
  }
  return rule && type ? null : type ?? lines.find(isRule)?.type ?? 'paragraph'
}

/** 选区涉及的块都是同一类型时返回该类型。 */
export function currentBlockType(state: EditorState): BlockType | null {
  return conversionSelection(state).current
}

export function canConvertBlocks(state: EditorState): boolean {
  return conversionSelection(state).mode !== 'blocked'
}

type ConversionSelection =
  | { mode: 'blocked'; current: BlockType | null }
  | { mode: 'fence'; current: 'codeBlock'; fence: SyntaxNode }
  | { mode: 'text'; current: BlockType | null; lines: BlockLine[] }

function conversionSelection(state: EditorState): ConversionSelection {
  const lines = selectedLines(state, 'convert')
  if (!lines) return { mode: 'blocked', current: null }
  const current = uniformType(lines)
  if (lines.some(info => info.type === 'codeBlock')) {
    const fence = selectedFence(state)
    return fence ? { mode: 'fence', current: 'codeBlock', fence } : { mode: 'blocked', current }
  }
  if (lines.some(isRule) && !lines.some(info => !isRule(info) && (!info.blank || info.list))) {
    return { mode: 'blocked', current }
  }
  return { mode: 'text', current, lines }
}

function conversionAllowed(selection: ConversionSelection, to: BlockType): boolean {
  return selection.mode === 'text' || (selection.mode === 'fence' && to === 'paragraph')
}

/** 子菜单和执行命令共用转换权限。 */
export function blockConversionMenuState(state: EditorState) {
  const selection = conversionSelection(state)
  return { current: selection.current, enabled: (to: BlockType) => conversionAllowed(selection, to) }
}

/** 选区整个落在同一个围栏代码块里时返回它：这时「转换为」只能转回正文。 */
export function selectedFence(state: EditorState): SyntaxNode | null {
  const { from, to } = state.selection.main
  const tree = ensureSyntaxTree(state, Math.min(state.doc.length, to + 1))
  if (!tree) return null
  const fenceAt = (pos: number, side: -1 | 1): SyntaxNode | null => {
    for (let node: SyntaxNode | null = tree.resolve(pos, side); node; node = node.parent) {
      if (node.name === 'FencedCode') return node
    }
    return null
  }
  const start = fenceAt(from, 1)
  return start && fenceAt(to, -1)?.from === start.from ? start : null
}

/** 代码块转回正文：去掉开头、收尾两行围栏，代码原样留下；围栏外紧挨着文字时留一个空行隔开。 */
function unwrapFence(state: EditorState, fence: SyntaxNode): TransactionSpec {
  const { doc } = state
  const open = doc.lineAt(fence.from)
  const mark = fence.lastChild
  const close = mark?.name === 'CodeMark' && mark.from > open.to ? doc.lineAt(mark.from) : null
  if (close && close.number === open.number + 1) return command({ from: open.from, to: close.to, insert: quotePrefix(open.text).trimEnd() })
  const hasText = (n: number) => n >= 1 && n <= doc.lines && !!doc.line(n).text.slice(quotePrefix(doc.line(n).text).length).trim()
  const changes: ChangeSpec[] = []
  const drop = (line: Line, neighbor: number) => {
    if (hasText(neighbor)) changes.push({ from: line.from, to: line.to, insert: quotePrefix(line.text).trimEnd() })
    else if (line.number < doc.lines) changes.push({ from: line.from, to: line.to + 1 })
    else changes.push({ from: line.from - 1, to: line.to })
  }
  drop(open, open.number - 1)
  if (close) drop(close, close.number + 1)
  return command(changes)
}

function isRule(info: BlockLine): boolean {
  return info.content?.name === 'HorizontalRule'
}

function command(changes: ChangeSpec, selection?: TransactionSpec['selection']): TransactionSpec {
  // The changes already specify the exact numbering and boundaries.
  // Leaving userEvent unset keeps list-renumber from editing adjacent items.
  return { changes, selection, annotations: isolateHistory.of('full'), scrollIntoView: true }
}

function fenceFor(text: string, minimum = 3): string {
  let size = minimum
  for (const match of text.matchAll(/`+/g)) size = Math.max(size, match[0].length + 1)
  return '`'.repeat(size)
}

function blankBetween(state: EditorState, pos: number, side: -1 | 1): string {
  const line = state.doc.lineAt(pos)
  const next = line.number + side
  return next >= 1 && next <= state.doc.lines && state.doc.line(next).text.trim() ? '\n' : ''
}

export function convertBlocks(state: EditorState, to: BlockType): TransactionSpec | null {
  const selection = conversionSelection(state)
  if (!conversionAllowed(selection, to)) return null
  if (selection.mode === 'fence') return unwrapFence(state, selection.fence)
  if (selection.mode !== 'text') return null
  const { lines } = selection
  const firstRule = lines.findIndex(isRule)
  const current = firstRule < 0 ? selection.current : uniformType(lines.filter(info => !isRule(info)))
  if (to === current && (to === 'paragraph' || to.startsWith('h'))) return null
  const changes: ChangeSpec[] = []
  let cursor: number | undefined
  if (firstRule < 0) {
    cursor = convertRun(state, lines, current, to, changes)
  } else {
    // 分隔线隔开两侧的转换。保留它两侧的空行，避免列表合并或引用把分隔线吸进去。
    let start = 0
    for (let end = firstRule; end <= lines.length; end++) {
      const rule = lines[end]
      if (rule && !isRule(rule)) continue
      let last = end
      if (start > 0) while (start < last && lines[start].blank && !lines[start].list) start++
      if (rule) while (last > start && lines[last - 1].blank && !lines[last - 1].list) last--
      if (start < last) convertRun(state, lines.slice(start, last), current, to, changes, rule?.line)
      start = end + 1
    }
  }
  return changes.length ? command(changes, cursor === undefined ? undefined : { anchor: cursor }) : null
}

function convertRun(
  state: EditorState, lines: BlockLine[], current: BlockType | null, to: BlockType, changes: ChangeSpec[], nextRule?: Line,
): number | undefined {
  const first = lines[0].line
  const last = lines[lines.length - 1].line
  if (to === 'codeBlock') {
    const fence = fenceFor(state.sliceDoc(first.from, last.to))
    const before = blankBetween(state, first.from, -1) + fence + '\n'
    changes.push(
      { from: first.from, insert: before },
      { from: last.to, insert: '\n' + fence + blankBetween(state, last.to, 1) },
    )
    return first.from === last.to ? first.from + before.length : undefined
  }

  const toggle = current === to
  const removeQuote = current === 'quote' && (to === 'quote' || to === 'paragraph')
  const toList = LIST_TYPES.has(to) && !toggle
  const toParagraph = to === 'paragraph' || (toggle && LIST_TYPES.has(to))
  const numbering = new Map<number, number>()
  const itemWidths = new Map<number, { shift: number; column: number; width: number; grew: boolean; item: SyntaxNode; oldWidth: number }>()
  const blockKey = (info: BlockLine): number => info.content?.from ?? info.item?.from ?? info.line.from
  let previousKey: number | undefined
  let previousMarkerWidth = 0
  for (let index = 0; index < lines.length; index++) {
    const info = lines[index]
    const { line, list, content, item } = info
    const prefix = quotePrefix(line.text)
    const key = blockKey(info)
    const continuation = previousKey === key
    previousKey = key
    const edit = (from: number, to: number, insert = '') => {
      if (state.sliceDoc(line.from + from, line.from + to) !== insert) {
        changes.push({ from: line.from + from, to: line.from + to, insert })
      }
    }
    if (to === 'quote' || removeQuote) {
      if (!removeQuote) edit(0, 0, '> ')
      else if (prefix) {
        const outer = prefix.slice(0, prefix.lastIndexOf('>'))
        const keep = quotePrefix(outer).length
        // Only remove the final quote layer, keeping the outer containers.
        edit(keep, prefix.length)
      }
      continue
    }
    if (info.blank && !list) {
      if (toList && index > 0 && index < lines.length - 1 && !item &&
        quotePrefix(lines[index - 1].line.text) === quotePrefix(lines[index + 1].line.text)) {
        changes.push({ from: line.from, to: line.to + 1 })
      }
      continue
    }
    const leader = prefix.length + (/^[ \t]*/.exec(line.text.slice(prefix.length))?.[0].length ?? 0)
    const bodyStart = list?.contentOffset ?? leader
    const level = content ? headingLevel(content.name) : 0
    const header = level ? content!.getChild('HeaderMark') : null
    const headerEnd = header?.from === line.from + bodyStart
      ? bodyStart + (/^#{1,6}(?:[ \t]+|$)/.exec(line.text.slice(bodyStart))?.[0].length ?? 0)
      : bodyStart

    if (toList) {
      const parent = item?.parent?.parent
      const parentItem = parent?.name === 'ListItem' ? parent : null
      const parentKey = parentItem?.from ?? -(info.quote?.from ?? 0) - 1
      if (continuation && !list) {
        const width = item ? itemWidths.get(item.from) : null
        const indent = expandIndent(line.text.slice(prefix.length, leader))
        const delta = width ? Math.max(width.shift, width.grew ? width.column + width.shift + width.width - indent : 0)
          : item ? 0 : previousMarkerWidth
        if (delta > 0) edit(prefix.length, prefix.length, ' '.repeat(delta))
        continue
      }
      const number = (numbering.get(parentKey) ?? 0) + 1
      numbering.set(parentKey, number)
      const marker = to === 'orderedList' ? `${number}.` : '-'
      const box = to === 'taskList' ? list?.box || '[ ] ' : ''
      const markerStart = list?.markerStart ?? leader
      const column = expandIndent(line.text.slice(prefix.length, markerStart))
      const parentWidth = parentItem ? itemWidths.get(parentItem.from) : null
      const shift = parentWidth ? Math.max(parentWidth.shift, parentWidth.column + parentWidth.shift + parentWidth.width - column) : 0
      const spacing = list && list.spaceEnd > list.markerEnd ? line.text.slice(list.markerEnd, list.spaceEnd) : ' '
      const width = expandIndent(marker + spacing, column + shift)
      previousMarkerWidth = width
      if (item) itemWidths.set(item.from, { shift, column, width, grew: width > (list?.markerWidth ?? 0), item, oldWidth: list?.markerWidth ?? 0 })
      if (shift) edit(prefix.length, prefix.length, ' '.repeat(shift))
      edit(markerStart, list ? bodyStart : headerEnd, marker + spacing + box)
      continue
    }

    if (continuation && !list) {
      if (item) edit(prefix.length, leader)
      continue
    }
    const marker = to.startsWith('h') ? '#'.repeat(Number(to.slice(1))) : ''
    if (marker && !list && header?.from === line.from + bodyStart) {
      edit(bodyStart, header.to - line.from, marker)
      continue
    }
    // Removing a list marker also removes the indentation owned by that item.
    const start = list ? prefix.length : leader
    if (list && toParagraph && index > 0 && !lines[index - 1].blank) {
      changes.push({ from: line.from, insert: prefix.trimEnd() + '\n' })
    }
    edit(start, headerEnd, marker ? marker + ' ' : '')
  }
  // 标记变宽（`- ` 换成 `1. `）时，没选中的续行和子项也要跟着右移，否则会脱离这一项。
  // 只处理选区之后、仍属于这一项的行；选区内的行在上面已经按同样的宽度挪过。
  if (toList) {
    const shifted = new Set<number>()
    for (const { item, width, oldWidth, shift } of itemWidths.values()) {
      const delta = shift + width - oldWidth
      if (delta <= 0 || item.to <= last.to) continue
      const end = Math.min(state.doc.lineAt(item.to).number, nextRule ? nextRule.number - 1 : Infinity)
      for (let n = last.number + 1; n <= end; n++) {
        if (shifted.has(n)) continue
        const line = state.doc.line(n)
        const prefix = quotePrefix(line.text)
        if (!line.text.slice(prefix.length).trim()) continue
        shifted.add(n)
        changes.push({ from: line.from + prefix.length, insert: ' '.repeat(delta) })
      }
    }
  }
  // Quote/list removal must not turn the converted text into a lazy continuation
  // of the container immediately above it.
  if (toggle || removeQuote || (toParagraph && nextRule) || (!toList && lines.some(info => info.list))) {
    const before = blankBetween(state, first.from, -1)
    const after = blankBetween(state, last.to, 1)
    if (before) changes.push({ from: first.from, insert: before })
    if (after) changes.push({ from: last.to, insert: after })
  }
  return undefined
}

export type InsertId = 'table' | 'codeBlock' | 'mathBlock' | 'mermaid' | 'hr' | 'footnote'

interface Template {
  lines: string[]
  row: number
  column: number
}

const TEMPLATES: Record<Exclude<InsertId, 'footnote'>, Template> = {
  table: { lines: ['|   |   |   |', '| --- | --- | --- |', '|   |   |   |'], row: 0, column: 2 },
  codeBlock: { lines: ['```', '', '```'], row: 1, column: 0 },
  mathBlock: { lines: ['$$', '', '$$'], row: 1, column: 0 },
  mermaid: { lines: ['```mermaid', '', '```'], row: 1, column: 0 },
  hr: { lines: ['---', '', ''], row: 2, column: 0 },
}

function containerPrefix(state: EditorState, info: BlockLine): { first: string; continuation: string } {
  const { item, line, list, blank, quote } = info
  const outerQuote = quotePrefix(line.text)
  let continuation = outerQuote
  let first = outerQuote
  if (quote) {
    const quoteLine = state.doc.lineAt(quote.from)
    const mark = quote.getChild('QuoteMark')
    const before = quoteLine.text.slice(0, (mark?.from ?? quote.from) - quoteLine.from)
    const directPrefix = quotePrefix(before)
    if (before.trimEnd() !== directPrefix.trimEnd()) {
      // A quote can start after a list marker. Its next line needs the
      // continuation indent of that item before the quote marker.
      continuation = directPrefix + ' '.repeat(expandIndent(before.slice(directPrefix.length))) + '> '
      first = continuation
    } else {
      continuation = outerQuote || quotePrefix(quoteLine.text)
      first = continuation
    }
  }
  if (item && (!quote || item.from >= quote.from)) {
    const itemLine = state.doc.lineAt(item.from)
    const marker = listPrefix(itemLine, item)
    if (marker) {
      const itemQuote = quotePrefix(itemLine.text)
      const indent = expandIndent(itemLine.text.slice(itemQuote.length, marker.markerStart)) + marker.markerWidth
      continuation = (outerQuote || itemQuote) + ' '.repeat(indent)
      first = continuation
    }
  }
  if ((blank || list?.isEmpty) && list) {
    first = line.text.slice(0, list.contentOffset)
    if (!/[ \t]$/.test(first)) first += ' '
  }
  return { first, continuation }
}

function insertAfterBlock(state: EditorState, lines: BlockLine[], template: Template): TransactionSpec {
  const current = lines[0]
  const last = lines[lines.length - 1].line
  const empty = current.blank || current.list?.isEmpty
  const prefix = containerPrefix(state, current)
  const from = blockInsertionPoint(lines)
  const to = empty ? current.line.to : from
  const gap = prefix.continuation.trimEnd()
  const previous = current.line.number > 1 ? state.doc.line(current.line.number - 1) : null
  const needsLeadingGap = previous && previous.text.slice(quotePrefix(previous.text).length).trim()
  const leading = empty
    ? needsLeadingGap && !current.list ? gap + '\n' : ''
    : '\n' + gap + '\n'
  const parts = template.lines.map((text, i) => (i === 0 ? prefix.first : prefix.continuation) + text)
  const cursor = from + leading.length + parts.slice(0, template.row).reduce((length, row) => length + row.length + 1, 0)
    + (template.row === 0 ? prefix.first.length : prefix.continuation.length) + template.column
  const next = last.number < state.doc.lines ? state.doc.line(last.number + 1) : null
  const nextHasContent = next && next.text.slice(quotePrefix(next.text).length).trim()
  const trailing = nextHasContent && template.lines.at(-1) ? '\n' + gap : ''
  return command({ from, to, insert: leading + parts.join('\n') + trailing }, { anchor: cursor })
}

/**
 * 行内的字面结构：往中间写字符会改变它的意思或把它写坏——公式、链接与图片的地址、行内代码、
 * 自动链接、HTML、注释、转义（`\*`）和字符实体（`&amp;`）。脚注插入点和行内格式命令共用这条边界（另见 document-math.ts）。
 */
const LITERAL_INLINE = new Set(['InlineCode', 'Autolink', 'URL', 'LinkTitle', 'HTMLTag', 'Comment', 'Image', 'Escape', 'Entity'])

/** pos 严格落在哪个字面结构中间（端点不算）。extra 追加要避开的节点，keep 是这次允许进入的节点。 */
function literalAt(state: EditorState, tree: Tree, pos: number, extra?: string, keep?: string): { from: number; to: number } | null {
  const math = mathRangeAt(state, pos)
  if (math && math.from < pos && pos < math.to) return math
  for (let node: SyntaxNode | null = tree.resolveInner(pos, 1); node; node = node.parent) {
    if (node.name === keep) return null
    if ((LITERAL_INLINE.has(node.name) || node.name === extra) && node.from < pos && pos < node.to) return node
  }
  return null
}

/**
 * 脚注引用写在哪：光标落在公式、链接、行内代码这类结构中间时，挪到整个结构的后面
 * （`[链接](https://exa[^1]mple)` 会把地址写坏，`$x[^1]+1$` 会写进公式，行内代码里的 `[^1]` 只是字面文字）。
 */
function footnoteReferencePoint(state: EditorState): number {
  let pos = state.selection.main.head
  const tree = ensureSyntaxTree(state, Math.min(state.doc.length, state.doc.lineAt(pos).to + 1))
  if (!tree) return pos
  // 落在行首的块标记里（`12. ` 的两个数字之间、`# ` 之前、引用号、任务框）：挪到正文开头，
  // 否则 `1[^1]2. text` 不再是列表项、`#[^1] 标题` 不再是标题
  const line = state.doc.lineAt(pos)
  let start = line.from
  for (;;) {
    while (start < line.to && /[ \t]/.test(state.sliceDoc(start, start + 1))) start++
    let mark: SyntaxNode | null = null
    for (let node: SyntaxNode | null = tree.resolveInner(start, 1); node; node = node.parent) {
      if (BLOCK_MARKS.has(node.name) && node.from === start) { mark = node; break }
    }
    if (!mark) break
    start = mark.to
  }
  if (pos < start) pos = start
  // 挪出一层之后可能落进外面那层（链接文字里的公式），挪到不再落在任何结构中间为止
  for (let range = literalAt(state, tree, pos, 'Link'); range; range = literalAt(state, tree, pos, 'Link')) pos = range.to
  return pos
}

/** 行首的块标记：标题的 `#`、列表标记、引用号、任务框。 */
const BLOCK_MARKS = new Set(['HeaderMark', 'ListMark', 'QuoteMark', 'TaskMarker'])

const htmlStarts = new WeakMap<Text, number | null>()

/**
 * 顶层没收尾的 HTML 块（`<!--`、`<script>` `<pre>` `<style>` `<textarea>`、`<?`、`<!X`、`<![CDATA[`）从哪一行开始。
 * CommonMark 里这几类只认结束标记，空行结束不了，后面整篇都会被吞进去；编辑器自己的解析器在空行处就结束了，
 * 界面上看不出来，换个渲染器才会发现。脚注定义写在它前面。结果按文档缓存。
 */
function unclosedHtmlStart(state: EditorState, tree: Tree): number | null {
  const cached = htmlStarts.get(state.doc)
  if (cached !== undefined) return cached
  let start: number | null = null
  const text = state.doc.toString()
  const opener = /^ {0,3}(<(?:script|pre|style|textarea)(?=[\s>]|$)|<!--|<\?|<!\[CDATA\[|<![A-Za-z])/gim
  for (let match = opener.exec(text); match && start === null; match = opener.exec(text)) {
    const at = match.index
    // 只认顶层、确实被解析成 HTML 块开头的那一行（代码块、引用、段落里的同样文字不算）。
    // 用 resolve 不用 resolveInner：后者会钻进挂载的 HTML 子树，那棵树的根也叫 Document。
    let node: SyntaxNode | null = tree.resolve(at + match[0].length - match[1].length, 1)
    while (node?.parent && node.parent.name !== 'Document') node = node.parent
    if (!node || !/^(HTMLBlock|CommentBlock|ProcessingInstructionBlock)$/.test(node.name)) continue
    if (state.doc.lineAt(node.from).from !== state.doc.lineAt(at).from) continue
    const head = match[1]
    const rest = text.slice(at + match[0].length)
    const closed = head.startsWith('<!--') ? rest.includes('-->')
      : head === '<?' ? rest.includes('?>')
        : head.startsWith('<![CDATA[') ? rest.includes(']]>')
          : head.startsWith('<!') ? rest.includes('>')
            : new RegExp(`</${head.slice(1)}>`, 'i').test(rest)
    if (!closed) start = state.doc.lineAt(at).from
  }
  htmlStarts.set(state.doc, start)
  return start
}

/** 文末追加的脚注定义会不会被吞掉：文档最后一个顶层块是没闭合的围栏，定义会写进代码里。 */
function definitionSwallowed(state: EditorState, tree: Tree): boolean {
  const last = tree.topNode.lastChild
  return last?.name === 'FencedCode' && swallowsFollowing(state, last)
}

/**
 * 行内格式要包住 [from, to]：和每个行内结构要么不相交，要么整个包住它，要么完全落在链接文字里。
 * 切进公式、链接地址、行内代码，或跨过链接的 `](` 都会写坏原文（`$x**+1**$`、`[x](**https://a**)`、`[a**](u)**`）。
 * link 为真时是要包成链接：落在已有链接文字里也不行（链接不能嵌套）。keep 是这次允许进入的节点（行内代码里去掉行内代码）。
 */
function wrapBreaksStructure(state: EditorState, tree: Tree, from: number, to: number, keep?: string, link = false): boolean {
  if (touchesMathInterior(state, from, to)) return true
  let broken = false
  tree.iterate({
    from, to,
    enter: (node) => {
      if (broken || node.to <= from || node.from >= to) return false
      // 包成链接时选区里不能已经有链接：链接不能嵌套，外层会变成一段裸文字
      if (link && (node.name === 'Link' || node.name === 'Autolink')) {
        broken = true
        return false
      }
      if (from <= node.from && node.to <= to) return false
      if (node.name === keep) return false
      if (node.name === 'Link' && !link) {
        const marks = node.node.getChildren('LinkMark')
        if (marks.length >= 2 && marks[0].to <= from && to <= marks[1].from) return
        broken = true
        return false
      }
      if (LITERAL_INLINE.has(node.name) || node.name === 'Link') {
        broken = true
        return false
      }
    },
  })
  return broken
}

/** 块级节点：块结构比较只看这些（行内的链接、强调不算）。 */
const BLOCK_NODES = new Set([
  'Document', 'Paragraph', 'Blockquote', 'BulletList', 'OrderedList', 'ListItem', 'Task',
  'ATXHeading1', 'ATXHeading2', 'ATXHeading3', 'ATXHeading4', 'ATXHeading5', 'ATXHeading6', 'SetextHeading1', 'SetextHeading2',
  'FencedCode', 'CodeBlock', 'HTMLBlock', 'CommentBlock', 'ProcessingInstructionBlock', 'LinkReference', 'HorizontalRule',
  'Table', 'TableHeader', 'TableRow', 'TableDelimiter',
])
const sourceSkeletons = new WeakMap<Tree, { doc: Text; from: number; to: number; value: string }>()

/**
 * 一段行范围里的块骨架：和这段行相交的每个块节点的种类、它在这段行里占的起止行，表格行另记格子数。
 * 行内命令不增删换行，所以改前改后骨架应当一模一样。比的是块节点本身，不是行首那个位置上是什么
 * （行首有缩进、引用号、列表标记都照样比得出来）；超出这段行的部分截掉，长列表、长引用不用整块比。
 */
function blockSkeleton(tree: Tree, doc: Text, from: number, to: number): string {
  const first = doc.lineAt(from).number
  const last = doc.lineAt(to).number
  const parts: string[] = []
  tree.iterate({
    from, to,
    enter: (node) => {
      if (!BLOCK_NODES.has(node.name) || node.name === 'Document') return
      if (node.to < from || node.from > to) return false
      const start = Math.max(first, doc.lineAt(node.from).number) - first
      const end = Math.min(last, doc.lineAt(Math.max(node.from, node.to - 1)).number) - first
      const cells = node.name === 'TableRow' || node.name === 'TableHeader' ? `#${node.node.getChildren('TableCell').length}` : ''
      parts.push(`${node.name}:${start}-${end}${cells}`)
      // 段落和标题下面只有行内节点，不参与块结构比较。
      if (node.name === 'Paragraph' || headingLevel(node.name)) return false
    },
  })
  return parts.join(' ')
}

/**
 * 行内命令（格式、加链接、移除链接、脚注引用）不能改动块结构，也不能改公式正文：改完重新解析，
 * 改动碰到的行（连同前后各一行，`---` 会把上一行变成标题）的块骨架要和原来一样。
 * 例如移除表头首格的 `[# 标题](url)` 会让表头变成标题行；移除 `- [# 标题](url)` 的链接会让列表里的段落变成标题；
 * 把 `1. label` 整行包成链接会让它退出列表；去掉格内 `` `a|b` `` 的反引号会把一格拆成两格。
 * 重新解析用原来的语法树做增量解析、只解析到这几行为止：上下文（前面没闭合的块、所在的列表）和整篇解析一致，
 * 长列表、长文档也不用从头解析。
 */
function keepsStructure(state: EditorState, _tree: Tree, changes: ChangeSet): boolean {
  const doc = state.doc
  let first = Infinity
  let last = -Infinity
  let inMath = false
  const ranges: ChangedRange[] = []
  changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    first = Math.min(first, doc.lineAt(fromA).number)
    last = Math.max(last, doc.lineAt(toA).number)
    inMath ||= touchesMathInterior(state, fromA, toA)
    ranges.push({ fromA, toA, fromB, toB })
  })
  if (first > last) return true
  // 删改落在公式里面（`[pre $x+1](u) +2$` 移除链接会删掉公式里的 `](u)`）
  if (inMath) return false
  first = Math.max(1, first - 1)
  last = Math.min(doc.lines, last + 1)
  const lo = doc.line(first).from
  const hi = doc.line(last).to
  const parser = state.facet(language)?.parser
  const tree = ensureSyntaxTree(state, Math.min(doc.length, hi + 1), 200)
  if (!parser || !tree || tree.length < Math.min(doc.length, hi + 1)) return false
  const next = changes.apply(doc)
  const nextLo = changes.mapPos(lo, -1)
  const nextHi = changes.mapPos(hi, 1)
  const fragments = TreeFragment.applyChanges(TreeFragment.addTree(tree), ranges)
  const parse = parser.startParse(new DocInput(next), fragments)
  parse.stopAt(Math.min(next.length, next.lineAt(nextHi).to + 1))
  let after: Tree | null = null
  while (!after) after = parse.advance()
  // 多种格式会试改同一段行。各自验改后的树，原本的骨架只读一次。
  let before = sourceSkeletons.get(tree)
  if (!before || before.doc !== doc || before.from !== lo || before.to !== hi) {
    before = { doc, from: lo, to: hi, value: blockSkeleton(tree, doc, lo, hi) }
    sourceSkeletons.set(tree, before)
  }
  return before.value === blockSkeleton(after, next, nextLo, nextHi)
}

/** 改动碰到公式内部（端点或整段落在定界符之间）：公式正文是 LaTeX，行内命令不能改它。 */
function touchesMathInterior(state: EditorState, from: number, to: number): boolean {
  for (const pos of [from, to]) {
    const math = mathRangeAt(state, pos)
    if (math && math.from < pos && pos < math.to) return true
  }
  return false
}

function insertFootnote(state: EditorState): TransactionSpec {
  const pos = footnoteReferencePoint(state)
  const source = state.doc.toString()
  const used = footnoteNumbers(source)
  let id = 1
  while (used.has(String(id))) id++
  const reference = `[^${id}]`
  const tail = source.slice(pos)
  const separator = tail.endsWith('\n\n') ? '' : tail.endsWith('\n') ? '\n' : '\n\n'
  // 文中有没收尾的 HTML 块时定义写在它前面，否则追加在文末
  const html = unclosedHtmlStart(state, ensureSyntaxTree(state, state.doc.length)!)
  if (html !== null) {
    const before = html === 0 || source.slice(0, html).endsWith('\n\n') ? '' : '\n'
    const definition = `${before}${reference}: `
    return command([{ from: pos, insert: reference }, { from: html, insert: definition + '\n\n' }], {
      anchor: html + reference.length + definition.length,
    })
  }
  const definition = `${separator}${reference}: `
  const changes = pos === state.doc.length ? { from: pos, insert: reference + definition }
    : [{ from: pos, insert: reference }, { from: state.doc.length, insert: definition }]
  return command(changes, { anchor: state.doc.length + reference.length + definition.length })
}

/** 脚注引用这一笔不能改块结构（例如写进表格分隔行）。菜单置灰与执行共用。 */
function referenceKeepsStructure(state: EditorState): boolean {
  const pos = footnoteReferencePoint(state)
  // 写在空行上就是新起一段，没有原来的结构可改
  if (!state.doc.lineAt(pos).text.trim()) return true
  const tree = ensureSyntaxTree(state, Math.min(state.doc.length, state.doc.lineAt(pos).to + 1))
  return !!tree && keepsStructure(state, tree, state.changes({ from: pos, insert: '[^0]' }))
}

function blockInsertionPoint(lines: BlockLine[]): number {
  const current = lines[0]
  return current.blank || current.list?.isEmpty ? current.line.from : lines[lines.length - 1].line.to
}

/** 没闭合的围栏代码会把后面的内容一直吞下去：写在它里面或它后面的东西都不会被当成 Markdown。 */
function swallowsFollowing(state: EditorState, node: SyntaxNode): boolean {
  if (node.name !== 'FencedCode') return false
  const last = node.lastChild
  return last?.name !== 'CodeMark' || last.from <= state.doc.lineAt(node.from).to
}

function safeInsertionPoints(state: EditorState, positions: number[]): boolean {
  const end = state.doc.lineAt(Math.max(...positions)).to
  const tree = ensureSyntaxTree(state, Math.min(state.doc.length, end + 1))
  if (!tree) return false
  return positions.every(pos => {
    for (const side of [-1, 1] as const) {
      for (let node: SyntaxNode | null = tree.resolveInner(pos, side); node; node = node.parent) {
        if (swallowsFollowing(state, node)) return false
      }
    }
    return true
  })
}

/** 每个实际写入点都必须落在未闭合围栏之外；菜单与命令执行共用。 */
function insertionLines(state: EditorState, footnote = false): BlockLine[] | null {
  const lines = selectedLines(state, 'insert')
  if (!lines || (footnote && lines.some(info => info.type === 'codeBlock'))) return null
  if (footnote) {
    // 引用写在正文里（不能改块结构）；定义追加在文末顶层（不能被前面没闭合的块吞掉）
    const tree = ensureSyntaxTree(state, state.doc.length)
    const reference = footnoteReferencePoint(state)
    if (!tree || !safeInsertionPoints(state, [reference]) || definitionSwallowed(state, tree)) return null
    // 引用落在没收尾的 HTML 块之后：换个渲染器引用会被吞掉
    const html = unclosedHtmlStart(state, tree)
    if (html !== null && reference >= html) return null
    return lines
  }
  return safeInsertionPoints(state, [blockInsertionPoint(lines)]) ? lines : null
}

export function insertBlock(state: EditorState, id: InsertId): TransactionSpec | null {
  const lines = insertionLines(state, id === 'footnote')
  if (!lines || (id === 'footnote' && !referenceKeepsStructure(state))) return null
  return id === 'footnote' ? insertFootnote(state) : insertAfterBlock(state, lines, TEMPLATES[id])
}

/** 「插入 → 图片…」能不能点：先判断，免得选完图才发现插不进去。 */
export function canInsertImage(state: EditorState): boolean {
  return insertionLines(state) !== null
}

export function insertImage(state: EditorState, url: string, alt = ''): TransactionSpec | null {
  const lines = insertionLines(state)
  if (!lines) return null
  const label = alt.replace(/[\\\[\]]/g, '\\$&').replace(/[\r\n]/g, ' ')
  // url 是已经编码好的地址（主进程按 shared/image-url.ts 生成），这里原样写入
  const image = `![${label}](${url})`
  return insertAfterBlock(state, lines, { lines: [image], row: 0, column: image.length })
}

export type InlineFormat = 'bold' | 'italic' | 'strikethrough' | 'inlineCode' | 'link'
export type WrappedFormat = Exclude<InlineFormat, 'link'>
const WRAPPERS = {
  bold: { node: 'StrongEmphasis', mark: '**' },
  italic: { node: 'Emphasis', mark: '*' },
  strikethrough: { node: 'Strikethrough', mark: '~~' },
  inlineCode: { node: 'InlineCode', mark: '`' },
} satisfies Record<WrappedFormat, { node: string; mark: string }>
const WRAPPED_FORMATS: WrappedFormat[] = ['bold', 'italic', 'strikethrough', 'inlineCode']
const WRAPPER_NODES = new Set<string>(WRAPPED_FORMATS.map(format => WRAPPERS[format].node))
const INLINE_FORMAT_NODES = new Set([...WRAPPER_NODES, 'Link', 'Autolink'])
const FORMAT_LINK_NODES = new Set(['Link', 'Autolink'])

function covers(state: EditorState, from: number, to: number, nodes: readonly Excluded[]): boolean {
  if (from === to) return nodes.some(node => node.from <= from && node.to >= to)
  let end = from
  for (const node of nodes) {
    if (node.to <= end) continue
    if (state.sliceDoc(end, Math.max(end, Math.min(node.from, to))).trim()) return false
    end = node.to
    if (end >= to) return true
  }
  return nodes.length > 0 && !state.sliceDoc(end, to).trim()
}

/**
 * 范围内的行内记号节点。公式是一个整体：Markdown 解析器不认公式，会把 `$x**y**z$` 里的 `**` 解析成加粗，
 * 这些节点不算（否则加粗整个公式时会把公式里的 `**` 当成记号删掉，改写 LaTeX）。
 */
function inlineNodes(state: EditorState, tree: Tree, from: number, to: number, names: Set<string>): SyntaxNode[] {
  const nodes: SyntaxNode[] = []
  tree.iterate({
    from, to,
    enter(ref) {
      if (!names.has(ref.name) || (from === to ? ref.from > from || ref.to < to : ref.from >= to || ref.to <= from)) return
      // 横跨公式边界的节点本身不算，它里面公式之外的子节点照常算。
      const math = mathRangeAt(state, ref.from + (ref.to > ref.from ? 1 : 0))
      if (math && math.from <= ref.from && ref.to <= math.to && (math.from < ref.from || ref.to < math.to)) return false
      if (touchesMathInterior(state, ref.from, ref.to)) return
      nodes.push(ref.node)
    },
  })
  return nodes
}

export function activeInlineFormats(state: EditorState): Set<InlineFormat> {
  const selection = inlineSelection(state)
  return selection ? readActiveInlineFormats(state, selection) : new Set()
}

function readActiveInlineFormats(state: EditorState, { tree, ranges }: InlineSelection): Set<InlineFormat> {
  if (!ranges.length) return new Set()
  const result = new Set<InlineFormat>([...WRAPPED_FORMATS, 'link'])
  for (const { from, to } of ranges) {
    const active = activeFormatsInRange(state, tree, from, to)
    for (const format of result) {
      if (!active.has(format)) result.delete(format)
    }
    if (!result.size) break
  }
  return result
}

function activeFormatsInRange(state: EditorState, tree: Tree, from: number, to: number): Set<InlineFormat> {
  const result = new Set<InlineFormat>()
  const grouped = new Map<string, Excluded[]>()
  const links: Excluded[] = []
  for (const node of inlineNodes(state, tree, from, to, INLINE_FORMAT_NODES)) {
    if (FORMAT_LINK_NODES.has(node.name)) {
      if (linkInfo(state, node)) links.push(node)
      continue
    }
    let range: Excluded = node
    for (let parent = node.parent; parent && WRAPPER_NODES.has(parent.name); parent = parent.parent) {
      if (range.from !== parent.firstChild?.to || range.to !== parent.lastChild?.from) break
      range = parent
    }
    const ranges = grouped.get(node.name)
    if (ranges) ranges.push(range)
    else grouped.set(node.name, [range])
  }
  for (const format of WRAPPED_FORMATS) {
    if (covers(state, from, to, grouped.get(WRAPPERS[format].node) ?? [])) result.add(format)
  }
  if (covers(state, from, to, links)) result.add('link')
  return result
}

function trimRange(state: EditorState, from: number, to: number): [number, number] {
  const raw = state.sliceDoc(from, to)
  return [from + raw.length - raw.trimStart().length, from + raw.trimEnd().length]
}

function wrapper(text: string, format: WrappedFormat): string {
  if (format !== 'inlineCode') return WRAPPERS[format].mark
  const mark = fenceFor(text, 1)
  return /^[ `]|[ `]$/.test(text) ? mark + ' ' : mark
}

function wrappedEdit(
  state: EditorState, tree: Tree, from: number, to: number, format: WrappedFormat, remove: boolean,
): { from: number; to: number; insert?: string }[] | null {
  const { node: name } = WRAPPERS[format]
  // Expand across an inline token if an edge cuts its delimiters in two.
  // While applying a format, absorb a partially selected run of that same
  // format. Ending and reopening it at the same position would form one
  // delimiter run and leave literal markers in the text.
  const selectedFrom = from
  const selectedTo = to
  const boundaryNodes = inlineNodes(state, tree, from, to, INLINE_FORMAT_NODES)
  for (const node of boundaryNodes) {
    if (node.name === name && remove) continue
    if (node.name === name) {
      from = Math.min(from, node.from)
      to = Math.max(to, node.to)
      continue
    }
    // 选区一头切进了记号（含正好从它的开头记号起、到它的结尾记号止）：扩到整个记号，别把成对的记号拆开
    if (node.from < from && from < node.to && node.to <= to) from = node.from
    if (from <= node.from && node.from < to && to < node.to) to = node.to
  }
  // 按实际要包住的范围（上面已经扩到完整的记号）校验：不能切进公式、链接地址这类结构
  if (wrapBreaksStructure(state, tree, from, to, format === 'inlineCode' ? 'InlineCode' : undefined)) return null
  const nodes = from === selectedFrom && to === selectedTo
    ? boundaryNodes.filter(node => node.name === name)
    : inlineNodes(state, tree, from, to, new Set([name]))
  const changes: { from: number; to: number; insert?: string }[] = []
  for (const node of nodes) {
    const open = node.firstChild!
    const close = node.lastChild!
    let contentFrom = open.to
    let contentTo = close.from
    if (format === 'inlineCode') {
      const content = state.sliceDoc(contentFrom, contentTo)
      if (content.startsWith(' ') && content.endsWith(' ') && content.trim()) {
        contentFrom++
        contentTo--
      }
    }
    const [beforeStart, beforeEnd] = trimRange(state, contentFrom, Math.max(contentFrom, from))
    const [afterStart, afterEnd] = trimRange(state, Math.min(to, contentTo), contentTo)
    if (beforeStart < beforeEnd) {
      changes.push({ from: beforeEnd, to: beforeEnd, insert: state.sliceDoc(close.from, close.to) })
    } else {
      changes.push({ from: open.from, to: contentFrom })
      from = Math.min(from, open.from)
    }
    if (afterStart < afterEnd) {
      changes.push({ from: afterStart, to: afterStart, insert: state.sliceDoc(open.from, open.to) })
    } else {
      changes.push({ from: contentTo, to: close.to })
      to = Math.max(to, close.to)
    }
  }
  // 要删、要补的记号都不能落在公式里面（`$x**y$ z**` 的 `**` 一半在公式里）
  if (changes.some(change => touchesMathInterior(state, change.from, change.to))) return null
  if (remove) return changes
  // Inline code is literal: retain other markup as source when wrapping.
  const deletions = changes.filter(change => change.to > change.from).sort((a, b) => b.from - a.from)
  let content = state.sliceDoc(from, to)
  for (const change of deletions) {
    content = content.slice(0, change.from - from) + content.slice(change.to - from)
  }
  const trimmed = content.trim()
  if (!trimmed) return []
  // Keep whitespace outside the new delimiters to satisfy CommonMark flanking.
  const start = content.length - content.trimStart().length
  const end = content.trimEnd().length
  const mark = wrapper(trimmed, format)
  const insert = content.slice(0, start) + mark + trimmed + [...mark].reverse().join('') + content.slice(end)
  return [...changes.filter(change => change.from === change.to), { from, to, insert }]
}

interface InlineRange extends Excluded {
  bounds: Excluded
}

interface InlineSelection {
  tree: Tree
  ranges: InlineRange[]
}

/** 表格、代码和字面块切断行内格式范围，只有整个选区落在一个格子里时才进入表格。 */
function inlineRanges(state: EditorState, tree: Tree, lines: BlockLine[]): InlineRange[] | null {
  const { from, to } = state.selection.main
  const ranges: InlineRange[] = []
  const add = (content: SyntaxNode, first: number, last: number) => {
    const heading = headingLevel(content.name) ? content.getChildren('HeaderMark') : []
    const start = heading[0]?.to ?? content.getChild('TaskMarker')?.to ?? content.from
    const end = heading.length > 1 ? heading[1].from : content.to
    const bounds = { from: Math.max(first, start), to: Math.min(last, end) }
    if (to < bounds.from || from > bounds.to) return
    const [a, b] = trimRange(state, Math.max(from, bounds.from), Math.min(to, bounds.to))
    if (a < b || from === to) ranges.push({ from: a, to: b, bounds })
  }
  const cell = lines[0]?.protection === 'table' ? tableCellAt(tree, from, to) : null
  if (cell) {
    add(cell, cell.from, cell.to)
    return ranges
  }

  for (let index = 0; index < lines.length; index++) {
    const { line, content, protection } = lines[index]
    if (protection === 'other') return null
    if (protection || !content || CODE.has(content.name) || isRule(lines[index])) continue
    let end = line.to
    // Markdown 可能把块公式或属性区的一部分解析进前后的段落。只保留没有受保护行的连续部分。
    while (index + 1 < lines.length && !lines[index + 1].protection && lines[index + 1].content?.from === content.from) {
      end = lines[++index].line.to
    }
    add(content, line.from, end)
  }
  return ranges
}

const inlineSelections = new WeakMap<EditorState, InlineSelection>()

function inlineSelection(state: EditorState): InlineSelection | null {
  const cached = inlineSelections.get(state)
  if (cached) return cached
  const end = state.doc.lineAt(Math.max(state.selection.main.from, state.selection.main.to - 1)).to
  const tree = ensureSyntaxTree(state, Math.min(state.doc.length, end + 1))
  if (!tree) return null
  const lines = selectedLines(state, 'inline', tree)
  const ranges = lines && inlineRanges(state, tree, lines)
  if (!ranges) return null
  const selection = { tree, ranges }
  inlineSelections.set(state, selection)
  return selection
}

function tableCellAt(tree: Tree, from: number, to: number): SyntaxNode | null {
  for (const side of [1, -1] as const) {
    for (let node: SyntaxNode | null = tree.resolveInner(from, side); node; node = node.parent) {
      if (node.name === 'TableCell') return node.from <= from && to <= node.to ? node : null
      if (node.name === 'Table') break
    }
  }
  return null
}

/** 选区能不能加行内格式（含表格格子里的文字）。 */
export function canFormatInline(state: EditorState): boolean {
  const selection = inlineSelection(state)
  return !!selection?.ranges.length &&
    selection.ranges.every(({ from, to }) => !wrapBreaksStructure(state, selection.tree, from, to))
}

/**
 * 把选区包成链接 `[选中文字](url)`；包不了（切进结构、落在已有链接里、会拆开表格格线）就是 null。
 * url 为空时光标停在括号里等用户输入网址。菜单置灰和执行共用。
 */
export function wrapLinkSpec(state: EditorState, url: string): TransactionSpec | null {
  const { from, to } = state.selection.main
  if (from === to) return null
  const inline = inlineSelection(state)
  // 一个链接只可能属于一个行内块；跨段也不能通过改写原有块结构变成一条链接。
  if (inline?.ranges.length !== 1) return null
  const { tree, ranges: [{ bounds }] } = inline
  if (from < bounds.from || to > bounds.to) return null
  if (wrapBreaksStructure(state, tree, from, to, undefined, true)) return null
  const text = state.sliceDoc(from, to)
  const inCell = ancestorsAt(tree, from).some(node => node.name === 'TableCell')
  const destination = linkDestination(url, inCell)
  const insert = `[${text}](${destination})`
  const changes = state.changes({ from, to, insert })
  if (!keepsStructure(state, tree, changes) || !isWholeLink(state, changes, from, insert.length, url)) return null
  const selection = url ? { anchor: from + 1, head: from + 1 + text.length } : { anchor: from + text.length + 3 }
  // 和其它格式命令一样是独立的一步、不标 input：不触发列表重排
  return command(changes, selection)
}

/**
 * 写出来的确实是一条链接：重新解析后，[from, from+length] 正好是一个链接节点，目标就是要写的网址。
 * 选中文字里有不成对的方括号、选区跨了段落（链接文字不能跨段）等情况，写出来就不是链接，不写。
 */
/**
 * 把字面网址写成 Markdown 的链接目标，读回来（parseLinkDestination）还是这个网址：
 * 会被当成字符实体的 `&名字;`、会被当成转义的 `\标点` 前面补反斜杠；含括号、空白、尖括号时用 `<…>` 包起来
 * （里面的尖括号转义）；在表格格子里 `|` 写成 `\|`，否则会被当成格线。
 */
function linkDestination(url: string, inCell: boolean): string {
  let body = url
    .replace(/&(?=#\d+;|#x[0-9a-f]+;|[a-z][a-z0-9]*;)/gi, '&amp;')
    // 反斜杠写成字符引用：放在标点前会被当成转义，放在末尾会把闭括号吃掉
    .replace(/\\/g, '&#92;')
  const pointy = /[\s()<>]/.test(body)
  if (pointy) body = body.replace(/</g, '&lt;').replace(/>/g, '&gt;')
  if (inCell) body = body.replace(/\|/g, '\\|')
  return pointy ? `<${body}>` : body
}

function ancestorsAt(tree: Tree, pos: number): SyntaxNode[] {
  const out: SyntaxNode[] = []
  for (let node: SyntaxNode | null = tree.resolveInner(pos, 1); node; node = node.parent) out.push(node)
  return out
}

function isWholeLink(state: EditorState, changes: ChangeSet, from: number, length: number, url: string): boolean {
  const next = state.update({ changes }).state
  const tree = ensureSyntaxTree(next, Math.min(next.doc.length, next.doc.lineAt(from + length).to + 1), 200)
  if (!tree) return false
  for (let node: SyntaxNode | null = tree.resolveInner(from, 1); node; node = node.parent) {
    if (node.name !== 'Link') continue
    if (node.from !== from || node.to !== from + length) return false
    const info = linkInfo(next, node)
    return !!info && info.url === url
  }
  return false
}

export function toggleInlineFormat(state: EditorState, format: WrappedFormat): TransactionSpec | null {
  if (state.selection.main.empty) return null
  const selection = inlineSelection(state)
  if (!selection) return null
  return inlineFormatSpec(state, selection, format, readActiveInlineFormats(state, selection).has(format))
}

/** 同一次菜单只读一遍选区的块和勾选状态，置灰仍调用执行命令用的方案。 */
export function inlineFormatMenuState(state: EditorState): { id: WrappedFormat; checked: boolean; enabled: boolean }[] {
  const selection = inlineSelection(state)
  const active = selection ? readActiveInlineFormats(state, selection) : null
  return WRAPPED_FORMATS.map(id => {
    const checked = active?.has(id) ?? false
    return { id, checked, enabled: !!selection && inlineFormatSpec(state, selection, id, checked) !== null }
  })
}

function inlineFormatSpec(
  state: EditorState, { tree, ranges }: InlineSelection, format: WrappedFormat, remove: boolean,
): TransactionSpec | null {
  const { from, to, anchor } = state.selection.main
  if (from === to) return null
  // 行内代码里再点「行内代码」是去掉它，可以进；其它格式不能切进字面结构
  const changes: ChangeSpec[] = []
  for (const range of ranges) {
    const edit = wrappedEdit(state, tree, range.from, range.to, format, remove)
    if (!edit || edit.some(change => change.from < range.bounds.from || change.to > range.bounds.to)) return null
    changes.push(...edit)
  }
  if (!changes.length) return null
  const changeSet = state.changes(changes)
  if (!keepsStructure(state, tree, changeSet)) return null
  const start = changeSet.mapPos(from, -1)
  const end = changeSet.mapPos(to, 1)
  // Include the new markers in the mapped selection so another toggle sees
  // the same logical range, including selections originally touching a mark.
  return command(changeSet, { anchor: anchor === from ? start : end, head: anchor === from ? end : start })
}

export interface LinkInfo {
  from: number
  to: number
  textFrom: number
  textTo: number
  urlFrom: number
  urlTo: number
  url: string
}

function linkInfo(state: EditorState, node: SyntaxNode): LinkInfo | null {
  const markers = node.getChildren('LinkMark')
  const destination = node.getChild('URL')
  const autolink = node.name === 'Autolink'
  if (autolink ? !destination || markers.length !== 2
    : markers.length !== 4 || state.sliceDoc(markers[2].from, markers[2].to) !== '(') return null
  let urlFrom = destination?.from ?? markers[2].to
  let urlTo = destination?.to ?? urlFrom
  if (state.sliceDoc(urlFrom, urlFrom + 1) === '<' && state.sliceDoc(urlTo - 1, urlTo) === '>') {
    urlFrom++
    urlTo--
  }
  // 普通链接的目标按 CommonMark 解码（去尖括号、反斜杠转义、字符实体），和渲染、导出共用一个解析；
  // 自动链接里的转义和实体按字面保留
  const raw = state.sliceDoc(urlFrom, urlTo)
  const url = autolink ? raw : parseLinkDestination(destination ? state.sliceDoc(destination.from, destination.to) : '')
  if (autolink && !/^https?:\/\//i.test(url)) return null
  return {
    from: node.from, to: node.to, urlFrom, urlTo, url,
    textFrom: autolink ? urlFrom : markers[0].to,
    textTo: autolink ? urlTo : markers[1].from,
  }
}

export function linkAt(state: EditorState, pos: number): LinkInfo | null {
  if (pos < 0 || pos > state.doc.length) return null
  const tree = ensureSyntaxTree(state, pos)
  if (!tree) return null
  const line = state.doc.lineAt(pos)
  // 块公式、属性区里的「链接」只是字面文字。先确认点中了链接再查（查公式要扫全文）
  const inProtected = () => {
    const ranges = protectedRanges(state).blocks
    const range = ranges[firstEndingFrom(ranges, line.from)]
    return !!range && range.from <= line.to
  }
  for (const side of [0, 1, -1] as const) {
    const path = ancestors(tree.resolve(pos, side))
    // 表格整张受保护，但格子里的链接照样是链接（选中格内链接文字时菜单要认得它）
    const inCell = path.some(node => node.name === 'TableCell')
    if (path.some(node => node.name === 'Image' || (PROTECTED.has(node.name) && !(inCell && node.name === 'Table')))) continue
    const link = path.find(node => node.name === 'Link' || node.name === 'Autolink')
    if (link) return inProtected() ? null : linkInfo(state, link)
  }
  return null
}

export function editLinkSelection(link: LinkInfo): TransactionSpec {
  // 富文本里网址是藏着的：同时让这一条链接露出源码（源码模式没装这个字段，效果被忽略）
  return {
    selection: { anchor: link.urlFrom, head: link.urlTo },
    effects: revealLinkEffect.of({ from: link.from, to: link.to }),
    scrollIntoView: true,
  }
}

/** 去掉链接只留文字；会改动块结构（表头首格的 `[# 标题](url)` 去掉后成了标题行）就是 null。 */
export function unlink(state: EditorState, link: LinkInfo): TransactionSpec | null {
  const changes = state.changes([
    { from: link.from, to: link.textFrom },
    { from: link.textTo, to: link.to },
  ])
  const tree = ensureSyntaxTree(state, link.to)
  if (!tree || !keepsStructure(state, tree, changes)) return null
  return command(changes, { anchor: link.from, head: link.from + link.textTo - link.textFrom })
}

/** 选区整个落在一条链接里（「链接」命令此时是移除它）。多条链接一起选中不算。 */
export function selectedLink(state: EditorState): LinkInfo | null {
  const { from, to } = state.selection.main
  if (from === to) return null
  const link = linkAt(state, from)
  return link && link.from <= from && to <= link.to ? link : null
}

/**
 * 「链接」命令现在做什么：选区在一条链接里就是移除（checked），否则是包成链接。
 * 菜单的勾选、置灰和执行共用这一个判断：做不了的就置灰。
 */
export function linkCommandState(state: EditorState): { checked: boolean; enabled: boolean } {
  const link = selectedLink(state)
  if (link) return { checked: true, enabled: unlink(state, link) !== null }
  return { checked: false, enabled: wrapLinkSpec(state, '') !== null }
}
