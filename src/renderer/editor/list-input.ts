// 列表与引用的输入手感。
//
// 有序列表的回车、退格、缩进、光标导航全部由 list-model.ts 驱动，
// 不再依赖 CodeMirror 默认的 insertNewlineContinueMarkupCommand（它会在松散列表多插空行、
// 把子列表过继给新同级项、把孤立空首项 `1. ` 直接吞掉）。
//
// 无序列表保留既有手感：行中回车续标记、待办框后退格只拆框、缩进落在 `> ` 之后。
// 列表正文按项拆分，引用正文按段拆分，空段上回车退出一层引用（与顶层段落一致）。

import { Decoration, EditorView, ViewPlugin, keymap, type DecorationSet, type ViewUpdate } from '@codemirror/view'
import { EditorSelection, EditorState, MapMode, Prec, RangeSetBuilder, StateEffect, StateField, type ChangeSpec, type Extension, type Line, type Text } from '@codemirror/state'
import { getIndentUnit, indentUnit, syntaxTree } from '@codemirror/language'
import type { SyntaxNode } from '@lezer/common'
import { renderedLinePrefix } from './live-preview'
import { outdentContainer } from './container-outdent'
import { deleteMarkupBackward, insertNewlineContinueMarkupCommand } from '@codemirror/lang-markdown'
import {
  BULLET_INDENT,
  ORDERED_INDENT,
  QUOTE_PREFIX_RE,
  QUOTE_TAB_GUARD,
  adjustLeadEdit,
  countQuotes,
  continueNumbering,
  excludedBlockAt,
  expandIndent,
  findFirstDirectChild,
  findIndentParent,
  findOutdentTarget,
  findPrevSibling,
  frontmatterEnd,
  isActiveOrderedListLine,
  isBlankAfterQuote,
  isEmptyListCode,
  isExcludedLine,
  structuralPrefixLength,
  containerIndentLength,
  lineTextOffset,
  parseEditableListLine,
  parseListLine,
  preserveListNumbering,
  scanListBlock,
  type BlockItem,
  type ListBlock,
  type ParsedListLine,
} from './list-model'
import { hiddenRangeAt, separatedLineAfter } from './paragraph-layout'

const BULLET_INDENT_STR = ' '.repeat(BULLET_INDENT)
const QUOTE_BLANK_RE = /^[ \t]*(?:>[ \t]*)+$/

/** 续行和续段都沿用所在列表项的缩进。 */
function continuationParagraph(state: EditorState, line: Line, body: number): boolean {
  for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(body, 1); node; node = node.parent) {
    if (node.name !== 'Paragraph' && node.name !== 'Task') continue
    const item = node.parent
    return item?.name === 'ListItem' && item.from < line.from
  }
  return false
}
const continueMarkup = insertNewlineContinueMarkupCommand({ nonTightLists: false })

/** 续行保留引用标记，首行的列表标记改成等宽缩进。 */
function continuationPrefix(state: EditorState, from: number, to: number): string {
  let at = from
  let prefix = ''
  syntaxTree(state).iterate({ from, to, enter(node) {
    if (node.name !== 'ListMark' || node.from < at || node.to > to) return
    prefix += state.sliceDoc(at, node.from) + ' '.repeat(node.to - node.from)
    at = node.to
  } })
  return prefix + state.sliceDoc(at, to)
}

function quoteContinuationPrefix(state: EditorState, quote: SyntaxNode): string {
  return continuationPrefix(state, state.doc.lineAt(quote.from).from, quote.from) + '> '
}

function ancestorAt(tree: ReturnType<typeof syntaxTree>, pos: number, name: string, side: -1 | 1 = -1): SyntaxNode | null {
  let node: SyntaxNode | null = tree.resolveInner(Math.min(pos, tree.length), side)
  while (node && node.name !== name) node = node.parent
  return node
}

/** 顶格懒续行按可见的普通正文编辑，默认换行恰好被列表分隔吸收时保留可输入的空段。 */
function enterVisibleLine(view: EditorView): boolean {
  const { state } = view, { head } = state.selection.main
  for (let count = 1; count <= 3; count++) {
    const spec = {
      changes: { from: head, insert: '\n'.repeat(count) },
      selection: { anchor: head + Math.min(count, 2) },
    }
    if (hiddenRangeAt(state.update(spec).state, spec.selection.anchor)) continue
    if (count === 1) return false
    view.dispatch({ ...spec, scrollIntoView: true, userEvent: 'input' })
    return true
  }
  return false
}

/** 带容器的代码续行需要列表缩进和真正的引用标记，代码中的 `>` 则是正文。 */
function continueCode(view: EditorView, code: SyntaxNode, line: Line): boolean {
  if (code.parent?.name === 'Document') return false
  const { state } = view
  const { from, to } = state.selection.main
  if (state.doc.lineAt(to).number !== line.number) return false
  const first = state.doc.lineAt(code.from)
  let prefix = continuationPrefix(state, first.from, code.from)
  if (first.number !== line.number) {
    let start = line.from
    let quoteCount = 0
    syntaxTree(state).iterate({ from: line.from, to: line.to, enter(node) {
      if (node.name !== 'QuoteMark' || node.from < start || node.to > line.to
        || !/^[ \t]*$/.test(state.sliceDoc(start, node.from))) return
      start = node.to
      quoteCount++
    } })
    // 围栏里的空引用行可以只写一个 `>`，续行仍须补齐引用和列表缩进。
    const indentation = /^[ \t]*/.exec(state.sliceDoc(start, line.to))![0]
    if (quoteCount === countQuotes(prefix) && start + indentation.length < line.to) {
      prefix = state.sliceDoc(line.from, start) + indentation
    }
  }
  const insert = '\n' + prefix
  view.dispatch({
    changes: { from, to, insert },
    selection: { anchor: from + insert.length },
    scrollIntoView: true,
    userEvent: 'input',
  })
  return true
}

/**
 * 退出空列表项：删掉列表前缀（引用内保留 `> `），光标留在这一行。
 * 段落排版可能收起新出现的空行。只在当前行补分隔，保留已有空段及其引用层级。
 */
function exitListItem(view: EditorView, line: Line, quoteLen: number, userEvent: 'input' | 'delete', indent = ''): boolean {
  const { state } = view
  const mark = line.text.slice(0, quoteLen).trimEnd()
  const previous = line.number > 1 ? state.doc.line(line.number - 1).text : null
  const exit = (before: number, after: number) => {
    const separator = `${mark}\n`
    // 保留原行换行；后补的分隔插到下一行之前，重做映射行尾时不会把光标推入这段分隔。
    const changes = state.changes([
      { from: line.from, insert: separator.repeat(before) },
      { from: line.from + quoteLen, to: line.to, insert: indent },
      ...(after ? [{ from: line.to + 1, insert: separator.repeat(after) }] : []),
    ])
    return { changes, selection: { anchor: changes.mapPos(line.to, 1) } }
  }
  const leaveAtEnd = userEvent === 'input' && line.number === state.doc.lines && previous !== null
  const plain = exit((indent || leaveAtEnd) && previous?.trimEnd() !== mark ? 1 : 0, 0)
  if (hiddenRangeAt(state.update(plain).state, plain.selection.anchor)) {
    const hasSeparator = [line.number - 1, line.number + 1].some(number =>
      number >= 1 && number <= state.doc.lines && /^[ \t>]*$/.test(state.doc.line(number).text))
    // 相邻已有分隔时优先只补一行。没有分隔时通常要在输入行两侧各补一行。
    const placements = hasSeparator ? [[1, 0], [0, 1], [1, 1], [2, 0], [0, 2]] : [[1, 1], [2, 0], [0, 2]]
    for (const [before, after] of placements) {
      if (after && line.number === state.doc.lines) continue
      const spec = exit(before, after)
      if (hiddenRangeAt(state.update(spec).state, spec.selection.anchor)) continue
      view.dispatch({ ...spec, scrollIntoView: true, userEvent })
      return true
    }
  }
  view.dispatch({ ...plain, scrollIntoView: true, userEvent })
  return true
}

function getTreeAndFm(state: EditorState) {
  return { tree: syntaxTree(state), fmEnd: frontmatterEnd(state.doc) }
}

/** 安全解析有序序号，保留合法的 `0.` 起点，绝不把 `0` 误转成 `1`。 */
function parseOrderDigits(digits: string): number {
  const n = Number.parseInt(digits, 10)
  return Number.isFinite(n) && n >= 0 ? n : 1
}

/** 列表项里的空段落上回车：这一段换成同级的新项，和段末连按两次回车出新项一致。 */
function enterEmptyItemParagraph(view: EditorView, line: Line): boolean {
  const { state } = view
  const { doc } = state
  const quote = QUOTE_PREFIX_RE.exec(line.text)?.[0] ?? ''
  const lead = line.text.slice(quote.length)
  if (!lead || lead.trim() || line.number < 3 || !isBlankAfterQuote(doc.line(line.number - 1).text)) return false
  let prev = doc.line(line.number - 1)
  while (prev.number > 1 && isBlankAfterQuote(prev.text)) prev = doc.line(prev.number - 1)
  if (isBlankAfterQuote(prev.text)) return false
  const tree = syntaxTree(state)
  const column = expandIndent(lead)
  for (let node: SyntaxNode | null = tree.resolveInner(prev.to, -1); node; node = node.parent) {
    if (node.name !== 'ListItem') continue
    const first = doc.lineAt(node.from)
    const self = parseEditableListLine(tree, first.text, first.from)
    if (!self || first.from + self.markerStart !== node.from || self.quoteDepth !== countQuotes(quote)) continue
    if (column < self.lead + self.markerWidth) continue
    const number = self.kind === 'ordered' ? parseOrderDigits(self.digits) + 1 : 0
    const marker = first.text.slice(0, self.markerStart) + (self.kind === 'ordered' ? String(number) + self.delim : self.bullet)
      + first.text.slice(self.markerEnd, self.markerEnd + 1) + (self.box ? '[ ] ' : '')
    view.dispatch({
      changes: { from: line.from, to: line.to, insert: marker },
      selection: { anchor: line.from + marker.length },
      annotations: self.kind === 'ordered' ? continueNumbering.of({ line: line.number, start: number }) : undefined,
      scrollIntoView: true, userEvent: 'input',
    })
    return true
  }
  return false
}

// 项内正文和标记行共用切分点。只吃掉同一段的软换行，后续块留在切口右侧。
function splitListItem(view: EditorView, line: Line, parsed: ParsedListLine | null): boolean {
  const { state } = view
  const { doc } = state
  const tree = syntaxTree(state)
  const pos = state.selection.main.head
  const side = pos === line.to ? -1 : 1
  const paragraph = ancestorAt(tree, pos, 'Paragraph', side) ?? ancestorAt(tree, pos, 'Task', side)
  const item = parsed ? ancestorAt(tree, line.from + parsed.markerStart, 'ListItem', 1) : paragraph?.parent
  if (item?.name !== 'ListItem') return false
  const first = doc.lineAt(item.from)
  const self = parsed ?? parseEditableListLine(tree, first.text, first.from)
  if (!self || first.from + self.markerStart !== item.from) return false
  // 项里的第二段及以后：回车在同一项里新起一段（见 handleEnter 的续段分支），不拆出新项。
  if (!parsed && paragraph?.prevSibling && paragraph.prevSibling.name !== 'ListMark') return false
  // 标记后多打的空格是正文：切分点以「标记 + 一个空格」为界，光标后的空格跟着正文走。
  const content = first.from + self.bodyStart
  const hasTail = item.to > first.to
  if (self.isEmpty && !hasTail) return false
  if (parsed && !self.isEmpty && paragraph?.parent?.from !== item.from) return false
  // 紧邻子列表的有序父项仍走插入首子项的规则。
  if (parsed && pos === line.to && self.kind === 'ordered' && !self.isEmpty
    && paragraph?.nextSibling?.name.endsWith('List') && doc.lineAt(paragraph.nextSibling.from).number === line.number + 1) return false

  // 续行的容器缩进止于哪里、正文从哪里开始。两者之间是用户多打的空白，正文前的空白不产生缩进。
  const bodyAt = (row: Line) => {
    const { from, lead } = subtreeIndent(row, self.quoteDepth)
    const column = self.lead + self.markerWidth
    return expandIndent(lead) >= column
      ? { body: from + containerIndentLength(lead, column, 'container'), text: row.from + lineTextOffset(row.text) } : null
  }
  let from = Math.max(pos, content), to = from
  if (!parsed) {
    const row = bodyAt(line)
    if (row === null || pos < row.body) return false // 顶格懒续行按普通正文处理
    if (pos < row.text) to = row.text
  }
  if (paragraph && !self.isEmpty) {
    const right = pos === line.to && paragraph.to > pos ? doc.line(line.number + 1) : line
    const row = right.number > first.number ? bodyAt(right) : null
    // 在续行正文前的空白里回车，按在行首断开：这些空白不跟到新项，否则新项标记后空格过多会变成缩进代码。
    if (row !== null && (pos === right.from - 1 || (pos >= row.body && pos <= row.text))
      && paragraph.from < right.from && paragraph.to > row.text
      && !ancestorAt(tree, right.from - 1, 'HardBreak')) {
      from = right.from - 1
      to = row.text
    }
  }
  const before = from === content && !!parsed
  const loose = (paragraph && doc.lineAt(paragraph.from).number > first.number)
    || (paragraph?.nextSibling && doc.lineAt(paragraph.nextSibling.from).number > doc.lineAt(paragraph.to).number + 1)
    || (self.isEmpty && hasTail && isBlankAfterQuote(doc.line(first.number + 1).text))
  const gap = loose ? '\n' + self.quotePrefix.trimEnd() + '\n' : '\n'
  const number = parseOrderDigits(self.digits)
  const marker = self.kind === 'ordered' ? String(before ? number : number + 1) + self.delim : self.bullet
  const prefix = first.text.slice(0, self.markerStart) + marker + first.text.slice(self.markerEnd, self.markerEnd + 1) + (self.box ? '[ ] ' : '')
  const insert = before ? prefix + gap : gap + prefix
  if (before) from = to = first.from
  // 拆到 10.、100. 等更宽的标记下时，同步移动归新项的续行和子块。
  const nextNumber = number + 1
  const growth = self.kind === 'ordered' ? String(nextNumber).length - self.digits.length : 0
  const tail = growth > 0
    ? subtreeIndentEdits(state, doc.lineAt(to).number + 1, doc.lineAt(item.to).number, self.quoteDepth, growth) : []
  const changes = state.changes([{ from, to, insert }, ...tail])
  view.dispatch({
    changes, selection: { anchor: changes.mapPos(before ? content : to, 1) },
    annotations: loose && self.kind === 'ordered'
      ? continueNumbering.of({ line: doc.lineAt(from).number + 2, start: nextNumber }) : undefined,
    scrollIntoView: true, userEvent: 'input',
  })
  return true
}

/**
 * 回车：
 *   · 容器内代码块保留容器前缀；顶层代码、HTML、表格与属性区放行默认换行；
 *   · 纯空引用行（`> `）单次回车直接退出一层引用；
 *   · 有序列表项由自研状态机精准处理（孤立空首项保留并续 `2.`、非首空项退出、
 *     嵌套空项先退一级、带子列表父项行尾插首子项、绝不因松散多插空行）；
 *   · 无序列表与普通引用继续走成熟路径，顶格普通行不触发懒续行。
 */
function handleEnter(view: EditorView): boolean {
  const { state } = view
  if (state.readOnly || view.composing || state.selection.ranges.length > 1) return false
  const range = state.selection.main
  const { tree, fmEnd } = getTreeAndFm(state)

  const startLine = state.doc.lineAt(range.from)
  if (startLine.from > fmEnd) {
    const block = excludedBlockAt(tree, range.from, -1) ?? excludedBlockAt(tree, range.from, 1)
    if (block?.name === 'CodeBlock' || block?.name === 'FencedCode') return continueCode(view, block, startLine)
  }
  if (isExcludedLine(state.doc, tree, startLine.number, fmEnd)) return false

  // 同行引用由内到外处理，列表标记只在光标处于列表正文时续号。
  const startParsed = parseEditableListLine(tree, startLine.text, startLine.from)
  const enclosingQuote = ancestorAt(tree, range.from, 'Blockquote')
  const nestedInList = !!startParsed && !!enclosingQuote
    && enclosingQuote.from >= startLine.from + startParsed.contentOffset
    && range.head > enclosingQuote.from
  if (range.empty && !startParsed && enterEmptyItemParagraph(view, startLine)) return true
  if (range.empty && !nestedInList && splitListItem(view, startLine, startParsed)) return true
  if (startParsed?.kind === 'ordered' && !nestedInList) {
    if (!range.empty) {
      const endLine = state.doc.lineAt(range.to)
      // 跨多行选区交给浏览器/CM 默认删选区换行（避免误把半张表合并续号）
      if (endLine.number !== startLine.number) return false
      return handleOrderedEnter(view, startLine, startParsed, range.from, range.to)
    }
    return handleOrderedEnter(view, startLine, startParsed, range.head, range.head)
  }

  if (!range.empty && (!nestedInList || state.doc.lineAt(range.to).number !== startLine.number
    || range.from <= enclosingQuote.from)) return false

  // 纯空引用行（空段）：一次回车退出一层引用（多层引用保留外层 `> ` 后的单个空格）。
  // 空段两侧只剩 `>` 的分隔行一起退一层，否则退出后留下一行看得见的空 `>`。
  if (QUOTE_BLANK_RE.test(startLine.text)) {
    const lastGt = startLine.text.lastIndexOf('>')
    if (range.head >= startLine.from + lastGt + 1) {
      const depth = countQuotes(startLine.text)
      const quote = ancestorAt(tree, startLine.from + lastGt, 'Blockquote', 1)
      // 只带走本段紧邻的隐藏分隔。可输入空段和另一块引用的标记仍属于它们各自的段落。
      const separator = (n: number): boolean => {
        const line = state.doc.line(n)
        if (!quote || !QUOTE_BLANK_RE.test(line.text) || !hiddenRangeAt(state, line.to)) return false
        const owner = ancestorAt(tree, line.from + line.text.lastIndexOf('>'), 'Blockquote', 1)
        return owner?.from === quote.from && owner.to === quote.to
      }
      let first = startLine.number, last = startLine.number
      while (first > 1 && separator(first - 1)) first--
      while (last < state.doc.lines && separator(last + 1)) last++
      let container = quote?.parent
      while (container && container.name !== 'Blockquote' && container.name !== 'ListItem') container = container.parent
      const inList = container?.name === 'ListItem'
      const listPrefix = startLine.text.slice(0, lastGt)
      const specs: { from: number; to?: number; insert: string }[] = []
      // 列表中的新空段必须和前一引用间隔一行，后续输入才能成为列表正文。
      if (inList && first === startLine.number) specs.push({ from: startLine.from, insert: listPrefix.trimEnd() + '\n' })
      for (let n = first; n <= last; n++) {
        const line = state.doc.line(n), active = n === startLine.number
        const outer = depth > 1 ? line.text.slice(0, line.text.lastIndexOf('>')).trimEnd() : ''
        const kept = active && inList ? listPrefix : outer
        specs.push({ from: line.from + kept.length, to: line.to, insert: active && !inList && depth > 1 ? ' ' : '' })
      }
      const changes = state.changes(specs)
      view.dispatch({
        changes,
        selection: { anchor: changes.mapPos(startLine.to, 1) },
        scrollIntoView: true,
        userEvent: 'input',
      })
      return true
    }
  }

  // 非列表行不交给 continueMarkup：
  //   · 顶格或带缩进的普通行（含未带空格的 `1.`、`  1.`、`1.\t`）直接放行普通换行，
  //     防止被懒续行塞缩进，或被官方命令误当空列表项删空/续出 `2.`；
  //   · 普通引用行（含 `> 1.`、`> 1.\t甲`）手动续当前引用前缀，不触发伪列表续号。
  // 引用段落和列表项的续段里，回车和顶层一样新起一段：中间隔一行只有容器标记的分隔，
  // 新段落带上同样的引用前缀与缩进。段落排版把分隔收成段距（见 paragraph-layout）。
  if (!startParsed || nestedInList) {
    const quotePrefix = QUOTE_PREFIX_RE.exec(startLine.text)?.[0] ?? ''
    const lead = /^[ \t]*/.exec(startLine.text.slice(quotePrefix.length))![0]
    const continuation = continuationParagraph(state, startLine, startLine.from + quotePrefix.length + lead.length)
    // 只带结构缩进：段落开头多打的空格是正文，不抄到新段落上（抄多了会变成缩进代码）。
    const indent = quotePrefix || continuation
      ? startLine.text.slice(quotePrefix.length, Math.max(quotePrefix.length, structuralPrefixLength(state.doc, tree, startLine))) : ''
    let depth = 0
    for (let node = enclosingQuote; node; node = node.parent) if (node.name === 'Blockquote') depth++
    const prefix = enclosingQuote && (nestedInList || countQuotes(quotePrefix) < depth)
      ? quoteContinuationPrefix(state, enclosingQuote) : quotePrefix + indent
    if (!prefix) return continuation && range.empty && range.head === startLine.to
      && startLine.number < state.doc.lines && enterVisibleLine(view)
    let from = range.from, to = range.to
    const paragraph = continuation && range.empty
      ? ancestorAt(tree, startLine.from + quotePrefix.length + lead.length, 'Paragraph', 1) : null
    if (paragraph) {
      // 光标在上一行末尾或续行正文前的空白里：换掉段内的软换行，续行正文前的空白不带到新段落。
      const row = range.head === startLine.to && paragraph.to > startLine.to ? state.doc.line(startLine.number + 1) : startLine
      const text = row.from + lineTextOffset(row.text)
      if (row !== startLine || (range.head >= row.from + structuralPrefixLength(state.doc, tree, row) && range.head <= text)) {
        to = text
        if (row.from > paragraph.from && !ancestorAt(tree, row.from - 1, 'HardBreak')) from = row.from - 1
      }
    }
    const insert = `\n${prefix.replace(/[ \t]+$/, '')}\n${prefix}`
    view.dispatch({
      changes: { from, to, insert },
      selection: { anchor: from + insert.length },
      annotations: nestedInList ? preserveListNumbering.of(true) : undefined,
      scrollIntoView: true,
      userEvent: 'input',
    })
    return true
  }

  // 无序空列表项（含紧跟普通段落下方刚敲完 `- `、尚未被语法树拆出 BulletList 的空项）：
  // 嵌套空项先退一级，一级空项直接清空前缀退出列表。
  if (startParsed.kind === 'bullet' && startParsed.isEmpty && range.head >= startLine.from + startParsed.bodyStart) {
    if (startParsed.lead > 0) return indentSingleLine(view, startLine.number, -1)
    return exitListItem(view, startLine, startParsed.quoteLen, 'input')
  }

  // 无序项正文首字前（`- |甲`）：与有序项 2b 一致，在上方插入完整的空同级项，光标留在原正文前。
  // 交给 continueMarkup 会先削掉光标前的空白，上一行只剩 `-`，渲染层不认它是列表（见 hasListSpace）。
  const bulletStart = startLine.from + startParsed.bodyStart
  const indent = startLine.text.slice(startParsed.quoteLen, startParsed.quoteLen + startParsed.leadChars)
  const marker = `${startParsed.quotePrefix}${indent}${startParsed.bullet} ${startParsed.box ? '[ ] ' : ''}`
  // 光标停在标记后多打的空格里：在光标处拆开，光标后的空格和正文跟到新的一项，新项标记后只带一个空格。
  // 交给 continueMarkup 会把多打的空格当成标记宽度抄到新项上，还会削掉光标前的空白。
  if (startParsed.kind === 'bullet' && !startParsed.isEmpty && range.empty
    && range.head > bulletStart && range.head <= startLine.from + startParsed.contentOffset) {
    const insert = `\n${marker}`
    view.dispatch({
      changes: { from: range.head, insert },
      selection: { anchor: range.head + insert.length },
      scrollIntoView: true,
      userEvent: 'input',
    })
    return true
  }
  if (startParsed.kind === 'bullet' && !startParsed.isEmpty && range.head <= bulletStart) {
    const upper = `${marker}\n`
    const changes = state.changes({ from: startLine.from, to: startLine.from, insert: upper })
    view.dispatch({
      changes,
      selection: { anchor: changes.mapPos(bulletStart, 1) },
      scrollIntoView: true,
      userEvent: 'input',
    })
    return true
  }

  return continueMarkup(view)
}

function handleOrderedEnter(
  view: EditorView,
  line: Line,
  self: ParsedListLine,
  selFrom: number,
  selTo: number,
): boolean {
  const { state } = view
  const { tree, fmEnd } = getTreeAndFm(state)
  // 按光标切分时以「标记 + 一个空格」为正文起点：多打的空格是正文，光标前的留在原项，光标后的跟到新项。
  const contentStart = line.from + self.bodyStart
  const block = scanListBlock(state.doc, line.number, tree, fmEnd)

  // 1. 空项（选区为空且正文为空）
  if (selFrom === selTo && self.isEmpty) {
    // 1a. 嵌套空子项：先退一级缩进，不一步退光
    if (self.lead > 0) {
      return indentSingleLine(view, line.number, -1)
    }
    // 1b. 一级空项：判断上方有没有同级有序前驱
    const prevSib = block ? findPrevSibling(block, line.number) : null
    if (!prevSib) {
      // 孤立空首项（刚敲完 `1. `）：保留第一行并续出下一号（`2. `）
      const nextNum = parseOrderDigits(self.digits) + 1
      const nextPrefix = `${self.quotePrefix}${nextNum}${self.delim} ${self.box ? '[ ] ' : ''}`
      const insert = `\n${nextPrefix}`
      view.dispatch({
        changes: { from: line.to, to: line.to, insert },
        selection: { anchor: line.to + insert.length },
        scrollIntoView: true,
        userEvent: 'input',
      })
      return true
    }
    // 1c. 非首空项（如 `1. 甲\n2. ` 或 `1. \n2. `）：删除列表前缀退出列表（引用内保留 `> `）
    return exitListItem(view, line, self.quoteLen, 'input')
  }

  // 2. 非空项：按光标位置决定切分方式
  // 如果用户仅选中了前缀部分（如手动选了 `"1. "`），放行默认删选区换行而非在上方插空项
  if (selFrom < selTo && selTo <= contentStart) return false

  const cutFrom = Math.max(selFrom, contentStart)
  const cutTo = Math.max(selTo, cutFrom)
  const after = line.text.slice(cutTo - line.from)
  const indentStr = line.text.slice(self.quoteLen, self.quoteLen + self.leadChars)
  const nextBox = self.box ? '[ ] ' : ''

  // 2a. 光标在行尾且下一行紧跟当前项的直接子列表：插入为该子列表的第一条子项
  // （中间夹着 Shift+Enter 软换行续行时不插在续行之上）
  if (after === '' && block) {
    const firstChild = findFirstDirectChild(block, line.number)
    if (firstChild && firstChild.lineNumber === line.number + 1) {
      const childLine = state.doc.line(firstChild.lineNumber)
      const childIndent = childLine.text.slice(
        firstChild.parsed.quoteLen,
        firstChild.parsed.quoteLen + firstChild.parsed.leadChars,
      )
      const childMarker = firstChild.parsed.kind === 'ordered'
        ? `1${firstChild.parsed.delim} `
        : `${firstChild.parsed.bullet} `
      const childBox = firstChild.parsed.box ? '[ ] ' : ''
      const insert = `\n${firstChild.parsed.quotePrefix}${childIndent}${childMarker}${childBox}`
      view.dispatch({
        changes: { from: cutFrom, to: cutTo, insert },
        selection: { anchor: cutFrom + insert.length },
        scrollIntoView: true,
        userEvent: 'input',
      })
      return true
    }
  }

  // 2b. 光标在正文首字前（`1. |甲`）：在上方插入空同级项，原项下移顺延，光标留在原正文前
  if (cutFrom === contentStart && cutTo === contentStart && after !== '') {
    const num = parseOrderDigits(self.digits)
    const upperLine = `${self.quotePrefix}${indentStr}${num}${self.delim} ${nextBox}\n`
    const changes = state.changes({ from: line.from, to: line.from, insert: upperLine })
    view.dispatch({
      changes,
      selection: { anchor: changes.mapPos(contentStart, 1) },
      scrollIntoView: true,
      userEvent: 'input',
    })
    return true
  }

  // 2c. 行中或行尾（无直接子列表）：单换行续下一项，绝不因松散列表多插空行
  const nextNum = parseOrderDigits(self.digits) + 1
  const nextPrefix = `${self.quotePrefix}${indentStr}${nextNum}${self.delim} ${nextBox}`
  const insert = `\n${nextPrefix}`
  view.dispatch({
    changes: { from: cutFrom, to: cutTo, insert },
    selection: { anchor: cutFrom + insert.length },
    scrollIntoView: true,
    userEvent: 'input',
  })
  return true
}

/** Shift+Enter：列表项内软换行续段，缩进对齐当前项正文，不新建序号。 */
function handleShiftEnter(view: EditorView): boolean {
  const { state } = view
  if (state.readOnly || view.composing || state.selection.ranges.length > 1) return false
  const range = state.selection.main
  const { tree, fmEnd } = getTreeAndFm(state)
  const line = state.doc.lineAt(range.from)
  if (isExcludedLine(state.doc, tree, line.number, fmEnd)) return false
  const self = parseEditableListLine(tree, line.text, line.from)
  if (!self) return false

  const pad = ' '.repeat(self.lead + self.markerWidth)
  const insert = `\n${self.quotePrefix}${pad}`
  const cutFrom = Math.max(range.from, line.from + self.contentOffset)
  const cutTo = Math.max(range.to, cutFrom)
  view.dispatch({
    changes: { from: cutFrom, to: cutTo, insert },
    selection: { anchor: cutFrom + insert.length },
    scrollIntoView: true,
    userEvent: 'input',
  })
  return true
}

/** 任务框后面那一格退格：只拆 `[ ] `，把列表标记和引用前缀留着。 */
function deleteTaskBox(view: EditorView): boolean {
  const { state } = view
  if (state.readOnly || view.composing || state.selection.ranges.length > 1) return false
  const range = state.selection.main
  if (!range.empty) return false
  const { tree, fmEnd } = getTreeAndFm(state)
  const line = state.doc.lineAt(range.head)
  if (isExcludedLine(state.doc, tree, line.number, fmEnd)) return false
  const self = parseEditableListLine(tree, line.text, line.from)
  if (!self || !self.box) return false
  if (range.head !== line.from + self.bodyStart) return false

  const contentStart = line.from + self.contentOffset
  const boxStart = contentStart - self.box.length
  view.dispatch({
    changes: { from: boxStart, to: contentStart, insert: '' },
    selection: { anchor: boxStart },
    userEvent: 'delete',
  })
  return true
}

// 刚拆掉标记的行，紧接着一次退格仍可把它退回顶格。原本的续行直接并回。
interface StrippedItem {
  anchor: number
  from: number
  quote: string
  trailingGap?: number
}
const strippedItem = StateEffect.define<StrippedItem>()
const strippedItemField = StateField.define<StrippedItem | null>({
  create: () => null,
  update(value, tr) {
    const effect = tr.effects.find(effect => effect.is(strippedItem))
    if (effect) return effect.value
    return tr.docChanged || (tr.selection && tr.selection.main.head !== value?.anchor) ? null : value
  },
})

// 连按退格时先撤去拆标记引入的分隔和缩进，再交还普通段落合并。
function unindentStrippedItem(view: EditorView): boolean {
  const { state } = view
  const saved = state.field(strippedItemField)
  if (!saved || state.readOnly || view.composing || state.selection.ranges.length !== 1
    || !state.selection.main.empty || state.selection.main.head !== saved.anchor) return false
  const { from, anchor, quote, trailingGap } = saved
  view.dispatch({
    changes: [
      { from, to: anchor, insert: quote },
      ...(trailingGap === undefined ? [] : [{ from: trailingGap, to: state.doc.lineAt(trailingGap).to + 1 }]),
    ],
    selection: { anchor: from + quote.length },
    annotations: preserveListNumbering.of(true), scrollIntoView: true, userEvent: 'delete',
  })
  return true
}

/**
 * 正文里连续的空白，退格一次只删一个字符。标记后多打的空格、引用里多打的空格、段首的空格都是用户
 * 敲的字：自带的退格会把标记后的空白一口删光，或在行首空白里按缩进单位删。
 * 只有一个空白（紧贴标记的分隔）时照旧交给后面的处理。代码等块里光标前全是空白时，
 * 那是代码自己的缩进，保留按缩进单位删；引用、列表里的代码行光标前有标记，也一次删一个。
 */
function deleteSpaceBackward(view: EditorView): boolean {
  const { state } = view
  if (state.readOnly || view.composing || state.selection.ranges.length > 1) return false
  const range = state.selection.main
  if (!range.empty) return false
  const line = state.doc.lineAt(range.head)
  if (range.head - line.from < 2 || !/^[ \t]{2}$/.test(state.sliceDoc(range.head - 2, range.head))) return false
  const { tree, fmEnd } = getTreeAndFm(state)
  if (line.from <= fmEnd) return false
  if (/^[ \t]*$/.test(state.sliceDoc(line.from, range.head)) && isExcludedLine(state.doc, tree, line.number, fmEnd)) return false
  view.dispatch({
    changes: { from: range.head - 1, to: range.head },
    selection: { anchor: range.head - 1 },
    scrollIntoView: true,
    userEvent: 'delete.backward',
  })
  return true
}

/**
 * 行首与紧贴标记之后的退格：
 *   · 有序列表：
 *       - 缩进子项 -> 整棵子树退一级缩进；
 *       - 一级第一项 -> 取消本行列表格式（下方项由重排器同事务归 1.，格式不丢）；
 *       - 一级非首项 -> 去掉标记，非空项成上一项的续行，空项留下当前行。
 *   · 无序列表 / 标题 `#` / 引用 `>`：保持既有逐级拆解手感。
 */
function deleteAtLineStart(view: EditorView): boolean {
  const { state } = view
  if (state.readOnly || view.composing || state.selection.ranges.length > 1) return false
  const range = state.selection.main
  if (!range.empty) return false
  const { tree, fmEnd } = getTreeAndFm(state)
  const line = state.doc.lineAt(range.head)
  if (isExcludedLine(state.doc, tree, line.number, fmEnd)) return false

  const self = parseEditableListLine(tree, line.text, line.from)
  if (self && range.head <= line.from + self.bodyStart) {
    if (self.lead > 0) return indentSingleLine(view, line.number, -1)

    const block = scanListBlock(state.doc, line.number, tree, fmEnd)
    const prevSib = block ? findPrevSibling(block, line.number) : null
    const item = ancestorAt(tree, line.from + self.markerStart, 'ListItem', 1)
    const previous = item?.prevSibling
    const sibling = prevSib?.parsed ?? (previous?.name === 'ListItem' ? parseListLine(state.doc.lineAt(previous.from).text) : null)
    const indent = sibling ? ' '.repeat(sibling.lead + sibling.markerWidth) : ''
    if (self.isEmpty) return exitListItem(view, line, self.quoteLen, 'delete', indent)
    if (sibling) {
      // 归入上一项的独立段落，已有分隔不重复插入。下一项也要与新段落隔开。
      const blank = self.quotePrefix.trimEnd() + '\n'
      const prefix = isBlankAfterQuote(state.doc.line(line.number - 1).text) ? '' : blank
      const insert = prefix + self.quotePrefix + indent
      const edits = [{ from: line.from, to: line.from + self.contentOffset, insert }]
      const next = item?.nextSibling
      if (next?.name === 'ListItem' && item && state.doc.lineAt(next.from).number === state.doc.lineAt(item.to).number + 1) {
        const row = state.doc.lineAt(next.from)
        edits.push({ from: row.from, to: row.from, insert: blank })
      }
      const changes = state.changes(edits)
      const anchor = line.from + insert.length
      const trailingGap = edits[1] && changes.mapPos(edits[1].from, -1)
      const numbering = self.kind === 'ordered' && next?.name === 'ListItem'
        ? continueNumbering.of({ line: changes.apply(state.doc).lineAt(changes.mapPos(next.from, 1)).number,
          start: parseOrderDigits(sibling.digits) + 1 }) : undefined
      view.dispatch({
        changes, selection: { anchor }, annotations: numbering,
        effects: strippedItem.of({ anchor, from: line.from, quote: self.quotePrefix, trailingGap }),
        scrollIntoView: true, userEvent: 'delete',
      })
      return true
    }

    // 第一项：取消列表格式（引用内保留 `> `），下方项由 renumberLists 同事务归 1.
    const from = line.from + self.quoteLen
    const to = line.from + self.contentOffset
    view.dispatch({
      changes: { from, to, insert: '' },
      selection: { anchor: from },
      scrollIntoView: true,
      userEvent: 'delete',
    })
    return true
  }

  const quotePrefix = QUOTE_PREFIX_RE.exec(line.text)?.[0] ?? ''
  const quoteLen = quotePrefix.length
  const bodyFrom = line.from + quoteLen
  const body = line.text.slice(quoteLen)
  const prefixEnd = renderedLinePrefix(state, line)
  if (!self && line.number > 1 && prefixEnd > line.from && range.head === prefixEnd) {
    // 同一个段落的后续物理行接回上一行。新引用首行仍按取消引用处理。
    let node: SyntaxNode | null = tree.resolveInner(prefixEnd, 1)
    while (node && node.name !== 'Paragraph' && node.name !== 'Task') node = node.parent
    if (node && node.from < line.from) {
      const to = state.doc.line(line.number - 1).to
      view.dispatch({
        changes: { from: to, to: prefixEnd },
        selection: { anchor: to },
        scrollIntoView: true,
        userEvent: 'delete',
      })
      return true
    }
  }

  const head = /^#{1,6}[ \t]?/.exec(body)
  if (head && head[0].length > 0 && range.head >= line.from + quoteLen && range.head <= line.from + quoteLen + head[0].length) {
    const from = line.from + quoteLen
    view.dispatch({
      changes: { from, to: from + head[0].length, insert: '' },
      selection: { anchor: from },
      userEvent: 'delete',
    })
    return true
  }

  if (quoteLen > 0 && range.head <= line.from + quoteLen) {
    if (line.text.length > quoteLen || range.head > line.from) {
      const innerMatch = />[ \t]?$/.exec(quotePrefix)
      const delFrom = innerMatch ? line.from + quoteLen - innerMatch[0].length : line.from
      view.dispatch({
        changes: { from: delFrom, to: line.from + quoteLen, insert: '' },
        selection: { anchor: delFrom },
        userEvent: 'delete',
      })
      return true
    }
  }

  return false
}

/** 合并相邻的可编辑行，同时跳过目标行本来不可见的容器前缀。 */
/**
 * 引用、列表里的代码块：行首退格、上一行行尾 Delete 把两行接起来，连同被接那一行的容器前缀一起删。
 * 前缀是隐藏的，只删换行会把 `>` 或列表缩进接进代码里；只删前缀会让这一行掉出容器。
 */
function joinContainerCode(view: EditorView, direction: -1 | 1): boolean {
  const { state } = view
  const range = state.selection.main
  if (view.composing || state.readOnly || !range.empty || state.selection.ranges.length !== 1) return false
  const line = state.doc.lineAt(range.head)
  const target = direction < 0 ? line : line.number < state.doc.lines ? state.doc.line(line.number + 1) : null
  if (!target || target.number === 1) return false
  const code = ancestorAt(syntaxTree(state), target.from, 'FencedCode', 1) ?? ancestorAt(syntaxTree(state), target.from, 'CodeBlock', 1)
  if (!code || code.parent?.name === 'Document' || state.doc.lineAt(code.from).number >= target.number || code.to < target.from) return false
  const prefixEnd = renderedLinePrefix(state, target)
  if (prefixEnd === target.from) return false
  if (direction < 0 ? range.head !== prefixEnd : range.head !== line.to) return false
  // 接到围栏上会改掉语言标记或拆掉收尾围栏，这一下什么也不做
  const fence = code.name === 'FencedCode' && (state.doc.lineAt(code.from).number === target.number - 1 && direction < 0
    || direction > 0 && code.lastChild?.name === 'CodeMark' && code.lastChild.from >= target.from && code.lastChild.from <= target.to)
  if (fence) return true
  const from = target.from - 1
  view.dispatch({
    changes: { from, to: prefixEnd },
    selection: { anchor: from },
    scrollIntoView: true,
    userEvent: direction < 0 ? 'delete.backward' : 'delete.forward',
  })
  return true
}

function deleteNextLinePrefix(view: EditorView): boolean {
  const { state } = view
  const range = state.selection.main
  if (view.composing || state.readOnly || !range.empty || state.selection.ranges.length !== 1) return false
  const line = state.doc.lineAt(range.head)
  if (range.head !== line.to || line.number === state.doc.lines) return false
  const next = state.doc.lineAt(separatedLineAfter(state, line.to) ?? line.to + 1)
  const { tree, fmEnd } = getTreeAndFm(state)
  if (isExcludedLine(state.doc, tree, line.number, fmEnd) || excludedBlockAt(tree, line.to, -1)) return false
  const end = renderedLinePrefix(state, next)
  if (isExcludedLine(state.doc, tree, next.number, fmEnd)
    || excludedBlockAt(tree, next.to, -1)) {
    // 保持代码等独立块；下一次按键可直接在它的正文中编辑。
    view.dispatch({ selection: { anchor: end }, scrollIntoView: true, userEvent: 'select' })
    return true
  }
  if (end === next.from) return false
  const adjustments: { from: number; to: number; insert: string }[] = []
  const parsed = parseEditableListLine(tree, next.text, next.from)
  if (parsed) {
    const item = ancestorAt(tree, next.from + parsed.markerStart, 'ListItem', 1)
    const parent = parseEditableListLine(tree, line.text, line.from)
    const width = parent && parent.quoteDepth === parsed.quoteDepth ? parent.lead + parent.markerWidth : 0
    const delta = width - parsed.lead - parsed.markerWidth
    const last = item ? state.doc.lineAt(Math.max(item.from, item.to - 1)).number : next.number
    for (let n = next.number + 1; delta && n <= last; n++) {
      const child = state.doc.line(n)
      if (isBlankAfterQuote(child.text)) continue
      const { from, lead } = subtreeIndent(child, parsed.quoteDepth)
      if (expandIndent(lead) < parsed.lead + parsed.markerWidth) continue
      const edit = adjustLeadEdit(lead, delta)
      adjustments.push({ from, to: from + edit.removeChars, insert: edit.replaceWith })
    }
  }
  view.dispatch({
    changes: [{ from: line.to, to: end, insert: '' }, ...adjustments],
    selection: { anchor: line.to }, scrollIntoView: true, userEvent: 'delete.forward',
  })
  return true
}

/** 代码语法树区分代码正文、真正的引用标记和列表缩进。围栏标记行没有正文，返回 null。 */
function codeBodyAt(state: EditorState, code: SyntaxNode, line: Line): { from: number; missingPrefix: string } | null {
  const first = state.doc.lineAt(code.from)
  if (code.name === 'FencedCode' && first.number === line.number) return null
  for (let child = code.childAfter(line.from); child && child.from < line.to; child = child.nextSibling) {
    if (child.name === 'CodeMark') return null
    if (child.name === 'CodeText') return { from: Math.max(line.from, child.from), missingPrefix: '' }
  }
  // 空代码行可能缺少容器前缀，写字前先补齐，代码才留在原来的引用或列表里。
  const prefix = continuationPrefix(state, first.from, code.from)
  const missingPrefix = prefix.startsWith(line.text) ? prefix.slice(line.length) : ''
  return { from: line.to, missingPrefix }
}

/**
 * 代码区的 Tab 只改代码正文：光标处写制表符，选区按行增加缩进；Shift+Tab 只退代码自己的缩进。
 * 外层引用标记、列表缩进和围栏都不动。
 */
function editCodeIndentation(view: EditorView, start: number, end: number, direction: 1 | -1): boolean {
  const { state } = view
  const { tree, fmEnd } = getTreeAndFm(state)
  const range = state.selection.main
  const specs: { from: number; to?: number; insert: string }[] = []
  let foundCode = false
  for (let n = start; n <= end; n++) {
    const line = state.doc.line(n)
    if (line.from <= fmEnd) continue
    const code = excludedBlockAt(tree, line.to, -1) ?? excludedBlockAt(tree, line.from, 1)
    if (code?.name !== 'FencedCode' && code?.name !== 'CodeBlock') continue
    if (isEmptyListCode(state.doc, code)) continue
    foundCode = true
    const body = codeBodyAt(state, code, line)
    if (!body) continue
    const { from, missingPrefix } = body
    if (direction === 1) {
      const pos = range.empty ? Math.max(from, range.head) : from
      specs.push({ from: pos, insert: missingPrefix + (range.empty ? '\t' : state.facet(indentUnit)) })
      continue
    }
    const leading = /^[ \t]*/.exec(state.sliceDoc(from, line.to))![0]
    const edit = adjustLeadEdit(leading, -getIndentUnit(state))
    if (edit.removeChars === 0) continue
    // 缩进到四列以内的同种围栏字符会被当成收尾标记。
    const opener = code.name === 'FencedCode' && code.firstChild
    if (opener && expandIndent(edit.replaceWith + leading.slice(edit.removeChars)) < 4) {
      const fence = state.sliceDoc(opener.from, opener.to)
      const text = state.sliceDoc(from + leading.length, line.to)
      if (text.startsWith(fence) && /^(?:`+|~+)[ \t]*$/.test(text)) continue
    }
    specs.push({ from, to: from + edit.removeChars, insert: edit.replaceWith })
  }
  if (specs.length > 0) {
    const changes = state.changes(specs)
    view.dispatch({
      changes,
      selection: EditorSelection.range(changes.mapPos(range.anchor, 1), changes.mapPos(range.head, 1)),
      scrollIntoView: true,
      userEvent: direction === 1 ? 'input.indent' : 'delete.dedent',
      annotations: preserveListNumbering.of(true),
    })
  }
  return foundCode
}

/**
 * Tab / Shift+Tab：
 *   · 单行列表项：按合法父项缩进/退缩进，整棵子树同步升降级；
 *     没有可挂靠的同级前项时，Tab 在正文光标处插入制表符；写在正文最前面时先垫保护字符（见 insertBodyTab）。
 *   · 多行选区含列表项：整批升降级选区内的列表行，不把选区删成 `\t`。
 *   · 引用内普通行：缩进落在 `> ` 之后，不把 `>` 推成代码块。
 */
function handleTab(view: EditorView, direction: 1 | -1): boolean {
  const { state } = view
  if (state.readOnly || view.composing || state.selection.ranges.length > 1) return false
  const range = state.selection.main
  const { tree, fmEnd } = getTreeAndFm(state)

  const startLine = state.doc.lineAt(range.from)
  const endPos = range.empty ? range.to : Math.max(range.from, range.to - (range.to > range.from && state.doc.lineAt(range.to).from === range.to ? 1 : 0))
  const endLine = state.doc.lineAt(endPos)

  if (startLine.number === endLine.number) {
    // Shift+Tab 先按结构退出容器（顶层列表项去标记、引用退出列表或移出引用），其余照旧。
    if (direction === -1 && startLine.from > fmEnd && outdentContainer(view, tree, startLine.number)) return true
    if (editCodeIndentation(view, startLine.number, endLine.number, direction)) return true
    if (isExcludedLine(state.doc, tree, startLine.number, fmEnd)) return false
    return indentSingleLine(view, startLine.number, direction)
  }

  return indentMultiLineSelection(view, startLine.number, endLine.number, direction)
    || editCodeIndentation(view, startLine.number, endLine.number, direction)
}

/**
 * 当前普通行上方是列表时，算出它可以对齐的列宽（如 `[0, 3, 5]`）：顶格，以及列表项正文的起点。
 * 上一行有字时，这一行不论缩进多少都接在上一行所在那一项的段落里（懒续行），先对齐那一项的正文，
 * 此后可以继续缩进；隔着空行时缩进决定归哪一层，每一层的正文各是一档。
 * 用于 Tab 对齐上级列表正文、Shift+Tab 逐级退回。
 */
function findContinuationAlign(
  doc: EditorState['doc'],
  tree: ReturnType<typeof syntaxTree>,
  fmEnd: number,
  lineNumber: number,
  quoteDepth: number,
): { levels: number[]; step: number } | null {
  let previous = lineNumber - 1
  while (previous >= 1 && isBlankAfterQuote(doc.line(previous).text)) previous--
  if (previous < 1 || isExcludedLine(doc, tree, previous, fmEnd)) return null
  const line = doc.line(previous)
  const quotePrefix = QUOTE_PREFIX_RE.exec(line.text)?.[0] ?? ''
  if (countQuotes(quotePrefix) !== quoteDepth) return null
  const indent = /^[ \t]*/.exec(line.text.slice(quotePrefix.length))?.[0].length ?? 0
  let item: ReturnType<ReturnType<typeof syntaxTree>['resolveInner']> | null = tree.resolveInner(line.from + quotePrefix.length + indent, 1)
  while (item && item.name !== 'ListItem') item = item.parent
  const columns: number[] = []
  for (; item; item = item.parent) {
    if (item.name !== 'ListItem') continue
    const parsed = parseListLine(doc.lineAt(item.from).text)
    if (parsed) columns.push(parsed.lead + parsed.markerWidth)
  }
  if (columns.length === 0) return null
  const tight = previous === lineNumber - 1
  return {
    levels: [0, ...(tight ? [columns[0]] : columns.reverse())],
    step: tight ? BULLET_INDENT : 0,
  }
}

/** 调整所在项的缩进时，只越过项外的引用；项内的引用标记要随整棵子树移动。 */
function subtreeIndent(line: Line, outerQuoteDepth: number): { from: number; lead: string } {
  const text = line.text
  const quote = /[ \t]*>[ \t]?/y
  for (let depth = 0; depth < outerQuoteDepth; depth++) {
    const at = quote.lastIndex
    if (!quote.test(text)) {
      quote.lastIndex = at
      break
    }
  }
  return { from: line.from + quote.lastIndex, lead: /^[ \t]*/.exec(text.slice(quote.lastIndex))![0] }
}

function subtreeIndentEdits(state: EditorState, start: number, end: number, quoteDepth: number, delta: number) {
  const specs: { from: number; to: number; insert: string }[] = []
  for (let n = start; n <= end; n++) {
    const line = state.doc.line(n)
    const { from, lead } = subtreeIndent(line, quoteDepth)
    if (!state.sliceDoc(from + lead.length, line.to)) continue
    const edit = adjustLeadEdit(lead, delta)
    if (edit.removeChars || edit.replaceWith) specs.push({ from, to: from + edit.removeChars, insert: edit.replaceWith })
  }
  return specs
}

/** 同一层外部引用里的语法父项决定退缩进后的停靠列。 */
function outdentParent(state: EditorState, self: ParsedListLine, item: SyntaxNode | null): ParsedListLine | null {
  let parent = item?.parent
  while (parent && parent.name !== 'ListItem') parent = parent.parent
  const parsed = parent ? parseListLine(state.doc.lineAt(parent.from).text) : null
  return parsed?.quoteDepth === self.quoteDepth ? parsed : null
}

function indentParent(
  state: EditorState,
  block: ListBlock | null,
  lineNumber: number,
  item: SyntaxNode | null,
): { parsed: ParsedListLine; acrossBlock: boolean } | null {
  const tight = block && findIndentParent(block, lineNumber)
  const previous = item?.prevSibling
  if (previous?.name === 'ListItem') {
    const line = state.doc.lineAt(previous.from)
    const parsed = parseListLine(line.text)
    if (parsed) return { parsed, acrossBlock: tight?.lineNumber !== line.number }
  }
  if (!tight) return null

  // 连续块按行首识别候选项，数字开头的段落续行也可能符合它的规则。
  // Tab 只往语法树中真实存在、且位于同一容器的列表项下面缩进。
  const marker = tight.lineFrom + tight.parsed.markerStart
  const candidate = ancestorAt(syntaxTree(state), marker, 'ListItem', 1)
  if (candidate?.from !== marker) return null
  const container = item?.parent?.parent
  const candidateContainer = candidate.parent?.parent
  if (container && (container.name !== candidateContainer?.name
    || container.from !== candidateContainer.from || container.to !== candidateContainer.to)) return null
  return { parsed: tight.parsed, acrossBlock: false }
}

/**
 * 在正文 `[from, to)` 处写一个制表符。写在正文最前面时，前导制表符会被 Markdown 当成
 * 代码缩进（或列表、引用前缀的一部分），所以先垫一个零宽保护字符，正文仍是原来的块。
 */
function insertBodyTab(view: EditorView, bodyFrom: number, from: number, to: number, guarded: boolean): void {
  const { state } = view
  const lineEnd = state.doc.lineAt(bodyFrom).to
  const guard = /^[ \t]*\u200b/.exec(state.sliceDoc(bodyFrom, lineEnd))?.[0]
  const start = Math.min(lineEnd, Math.max(from, bodyFrom + (guard?.length ?? 0)))
  const end = Math.min(lineEnd, Math.max(to, start))
  const insert = guarded && !guard && !/[^ \t]/.test(state.sliceDoc(bodyFrom, start)) ? QUOTE_TAB_GUARD + '\t' : '\t'
  view.dispatch({
    changes: { from: start, to: end, insert },
    selection: { anchor: start + insert.length },
    scrollIntoView: true,
    userEvent: 'input',
    annotations: preserveListNumbering.of(true),
  })
}

function indentSingleLine(view: EditorView, lineNumber: number, direction: 1 | -1): boolean {
  const { state } = view
  const { tree, fmEnd } = getTreeAndFm(state)
  const range = state.selection.main
  const line = state.doc.line(lineNumber)
  const self = parseEditableListLine(tree, line.text, line.from)

  if (!self) {
    const quotePrefix = QUOTE_PREFIX_RE.exec(line.text)?.[0] ?? ''
    const quoteLen = quotePrefix.length
    const bodyFrom = line.from + quoteLen
    const body = line.text.slice(quoteLen)
    const leadRaw = /^[ \t]*/.exec(body)?.[0] ?? ''

    // 紧贴列表块下方的非空普通行：行首 Tab 按上级列表正文对齐（用空格，避免叠 \t 且自动接回下半段序号），
    // Shift+Tab 逐级干净退回顶格（不再走默认 2 空格退格卡在半截缩进）。
    if (body.trim() !== '') {
      const cont = findContinuationAlign(state.doc, tree, fmEnd, lineNumber, countQuotes(quotePrefix))
      if (cont) {
        const curCols = expandIndent(leadRaw)
        if (direction === 1 && range.empty && range.head <= bodyFrom + leadRaw.length) {
          const aligned = cont.levels.find(c => c > curCols)
          if (aligned === undefined && !cont.step) return true
          const nextCols = aligned ?? curCols + cont.step
          const replacement = ' '.repeat(nextCols)
          view.dispatch({
            changes: { from: bodyFrom, to: bodyFrom + leadRaw.length, insert: replacement },
            selection: { anchor: bodyFrom + replacement.length },
            scrollIntoView: true,
            userEvent: 'input',
          })
          return true
        }
        if (direction === -1 && leadRaw.length > 0) {
          const aligned = [...cont.levels].reverse().find(c => c < curCols) ?? 0
          const prevCols = cont.step && curCols > cont.levels.at(-1)!
            ? Math.max(aligned, curCols - cont.step) : aligned
          const replacement = ' '.repeat(prevCols)
          const changes = state.changes({ from: bodyFrom, to: bodyFrom + leadRaw.length, insert: replacement })
          const anchor = Math.min(changes.newLength, Math.max(bodyFrom + replacement.length, changes.mapPos(range.head, -1)))
          view.dispatch({
            changes,
            selection: { anchor },
            scrollIntoView: true,
            userEvent: 'input',
          })
          return true
        }
      }
    }

    // 普通行和引用行的 Tab 都是在光标处写制表符（有选区就替换选区），不整行缩进。
    // 普通空行不加保护：只有空白的行仍是段落分隔。
    if (direction === 1) {
      insertBodyTab(view, bodyFrom, range.from, range.to, !!quotePrefix || body.trim() !== '')
      return true
    }
    if (!quotePrefix) return false
    const spaces = /^[ \t]+/.exec(body)?.[0] ?? ''
    if (!spaces) return true
    const edit = adjustLeadEdit(spaces, -BULLET_INDENT)
    if (edit.removeChars === 0 && edit.replaceWith === '') return true
    const changes = state.changes({ from: bodyFrom, to: bodyFrom + edit.removeChars, insert: edit.replaceWith })
    const anchor = Math.min(changes.newLength, Math.max(bodyFrom, changes.mapPos(range.head, -1)))
    view.dispatch({
      changes,
      selection: { anchor },
      scrollIntoView: true,
      userEvent: 'input',
    })
    return true
  }

  const block = scanListBlock(state.doc, lineNumber, tree, fmEnd)
  const blockIdx = block?.itemIndexByLine.get(lineNumber)
  const blockItem: BlockItem | null = block && blockIdx !== undefined ? block.items[blockIdx] : null
  const actualItem = ancestorAt(tree, line.from + self.markerStart, 'ListItem', 1)
  const parsedEnd = actualItem ? state.doc.lineAt(Math.max(actualItem.from, actualItem.to - 1)).number : lineNumber
  const subtreeEnd = Math.max(blockItem?.subtreeEndLine ?? lineNumber, parsedEnd)

  if (direction === 1) {
    const target = indentParent(state, block, lineNumber, actualItem)
    if (!target) {
      // 没有可挂靠的同级前项：在正文光标处写制表符。空项不加保护，原有的空项连按 Tab 不变。
      insertBodyTab(view, line.from + self.bodyStart, range.from, range.to, !self.isEmpty)
      return true
    }

    const parent = target.parsed
    const step = parent.kind === 'ordered' ? ORDERED_INDENT : BULLET_INDENT
    const targetLead = Math.max(parent.lead + parent.markerWidth, parent.lead + step)
    const delta = targetLead - self.lead
    if (delta <= 0) return true

    const specs = subtreeIndentEdits(state, lineNumber, subtreeEnd, self.quoteDepth, delta)
    if (target.acrossBlock && self.kind === 'ordered') specs.splice(1, 0, {
      from: line.from + self.markerStart, to: line.from + self.markerStart + self.digits.length, insert: '1',
    })
    const changes = state.changes(specs)
    const anchor = Math.min(changes.newLength, Math.max(0, changes.mapPos(range.head, 1)))
    view.dispatch({
      changes,
      selection: { anchor },
      scrollIntoView: true,
      userEvent: 'input',
    })
    return true
  }

  // Shift+Tab 退缩进
  if (self.lead === 0) return true
  const parent = block ? findOutdentTarget(block, lineNumber) : null
  const semanticParent = outdentParent(state, self, actualItem)
  const acrossBlank = parent ? null : semanticParent
  const targetLead = semanticParent?.lead ?? (actualItem ? 0 : parent?.parsed.lead ?? 0)
  const delta = self.lead - targetLead
  if (delta <= 0) return true

  const specs = subtreeIndentEdits(state, lineNumber, subtreeEnd, self.quoteDepth, -delta)
  if (acrossBlank?.kind === 'ordered' && self.kind === 'ordered' && acrossBlank.delim === self.delim) {
    specs.splice(1, 0, {
      from: line.from + self.markerStart,
      to: line.from + self.markerStart + self.digits.length,
      insert: String(parseOrderDigits(acrossBlank.digits) + 1),
    })
  }
  if (specs.length === 0) return true
  const changes = state.changes(specs)
  const lineStartInNew = changes.mapPos(state.doc.line(lineNumber).from, -1)
  const nextAnchor = Math.min(
    changes.newLength,
    Math.max(lineStartInNew + self.quoteLen, changes.mapPos(range.head, -1)),
  )
  view.dispatch({
    changes,
    selection: { anchor: nextAnchor },
    scrollIntoView: true,
    userEvent: 'input',
  })
  return true
}

function indentMultiLineSelection(
  view: EditorView,
  startLineNum: number,
  endLineNum: number,
  direction: 1 | -1,
): boolean {
  const { state } = view
  const { tree, fmEnd } = getTreeAndFm(state)
  let firstListLine = -1
  let firstParsed: ParsedListLine | null = null
  for (let ln = startLineNum; ln <= endLineNum; ln++) {
    if (isExcludedLine(state.doc, tree, ln, fmEnd)) continue
    const line = state.doc.line(ln)
    const parsed = parseEditableListLine(tree, line.text, line.from)
    if (parsed) {
      firstListLine = ln
      firstParsed = parsed
      break
    }
  }
  if (firstListLine < 0 || !firstParsed) return false

  // 确认整批里第一条列表项在 direction === 1 时上方存在父项（避免把列表首项推进代码块）
  let indentStep = 0
  let indentBlock: ListBlock | null = null
  let indentList: SyntaxNode | null = null
  if (direction === 1) {
    indentBlock = scanListBlock(state.doc, firstListLine, tree, fmEnd)
    const mark = state.doc.line(firstListLine).from + firstParsed.markerStart
    const firstItem = ancestorAt(tree, mark, 'ListItem', 1)
    indentList = firstItem?.parent ?? null
    const parent = indentParent(state, indentBlock, firstListLine, firstItem)?.parsed
    if (!parent) return true
    const step = parent.kind === 'ordered' ? ORDERED_INDENT : BULLET_INDENT
    indentStep = Math.max(parent.lead + parent.markerWidth, parent.lead + step) - firstParsed.lead
    if (indentStep <= 0) return true
  }

  const specs: { from: number; to: number; insert: string }[] = []
  let subtreeEnd = 0
  let quoteDepth = 0
  let delta = 0
  for (let ln = firstListLine; ln <= Math.max(endLineNum, subtreeEnd); ln++) {
    const line = state.doc.line(ln)
    if (ln > subtreeEnd) {
      if (isExcludedLine(state.doc, tree, ln, fmEnd)) continue
      const parsed = parseEditableListLine(tree, line.text, line.from)
      if (!parsed) continue
      const item = ancestorAt(tree, line.from + parsed.markerStart, 'ListItem', 1)
      // 整批只移动这组同级项及其子树。跨选的正文和其它列表不能变成它的续段。
      if (direction === 1 && ln !== firstListLine && !indentBlock?.itemIndexByLine.has(ln)
        && !(indentList && item?.parent?.from === indentList.from && item.parent.to === indentList.to)) continue
      quoteDepth = parsed.quoteDepth
      if (item) subtreeEnd = state.doc.lineAt(Math.max(item.from, item.to - 1)).number
      delta = direction === 1 ? indentStep : Math.min(0, (outdentParent(state, parsed, item)?.lead ?? 0) - parsed.lead)
    }
    if (!delta) continue
    const { from, lead } = subtreeIndent(line, quoteDepth)
    if (!state.sliceDoc(from + lead.length, line.to)) continue
    const edit = adjustLeadEdit(lead, delta)
    if (edit.removeChars || edit.replaceWith) specs.push({ from, to: from + edit.removeChars, insert: edit.replaceWith })
  }

  if (specs.length === 0) return true
  const changes = state.changes(specs)
  const sel = state.selection.main
  view.dispatch({
    changes,
    selection: EditorSelection.range(changes.mapPos(sel.anchor, 1), changes.mapPos(sel.head, 1)),
    scrollIntoView: true,
    userEvent: 'input',
  })
  return true
}

/**
 * Home / Cmd+Left：在带渲染前缀的第一视觉行上落到正文首字前；
 * 软折行到第二+视觉行时保留回到当前视觉行首的原生行为。
 */
function moveRenderedLineStart(view: EditorView, select: boolean): boolean {
  const { state } = view
  if (state.selection.ranges.length > 1) return false
  const range = state.selection.main
  const line = state.doc.lineAt(range.head)
  const contentStart = renderedLinePrefix(state, line)
  if (contentStart === line.from) return false
  // 软折行下先测当前视觉行首，只有回到物理行首（即在第一视觉行）时才重定向到正文首字前
  const boundary = view.moveToLineBoundary(range, false)
  if (boundary.head > contentStart) return false
  const target = contentStart
  view.dispatch({
    selection: select ? EditorSelection.range(range.anchor, target) : EditorSelection.cursor(target),
    scrollIntoView: true,
    userEvent: 'select',
  })
  return true
}

/** ArrowLeft / Option+Left：从正文首字前按左，直接跨过渲染前缀到上一行末尾。 */
function moveRenderedLeft(view: EditorView): boolean {
  const { state } = view
  if (state.selection.ranges.length > 1) return false
  const range = state.selection.main
  if (!range.empty) return false
  const line = state.doc.lineAt(range.head)
  const contentStart = renderedLinePrefix(state, line)
  if (contentStart === line.from) return false
  if (range.head > contentStart) return false
  const target = line.number > 1 ? state.doc.line(line.number - 1).to : contentStart
  view.dispatch({
    selection: EditorSelection.cursor(target),
    scrollIntoView: true,
    userEvent: 'select',
  })
  return true
}

/**
 * 双击有序列表序号（`.cm-md-listmark`）：直接选中纯数字区间，方便修改列表起始号
 * （改完由 list-renumber 同事务顺延同组后续项）。单击仍走 渲染前缀规则落正文首字前。
 * 用 domEventHandlers 直接 dispatch 而非 mouseSelectionStyle，避免 CM6 把选区右端按
 * 渲染前缀原子区间扩到 `. ` 后面。
 */
const selectOrderedMarkOnDoubleClick = Prec.high(EditorView.domEventHandlers({
  mousedown(event, view) {
    if (event.button !== 0 || event.detail !== 2 || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) {
      return false
    }
    const target = event.target instanceof Element ? event.target : (event.target as Node | null)?.parentElement ?? null
    const markEl = target?.closest('.cm-md-listmark')
    if (!markEl) return false
    let pos: number
    try {
      pos = view.posAtDOM(markEl)
    } catch {
      return false
    }
    const { doc } = view.state
    const line = doc.lineAt(Math.min(pos, doc.length))
    const self = isActiveOrderedListLine(doc, syntaxTree(view.state), line.number, frontmatterEnd(doc))
    if (!self || !self.digits) return false
    const from = line.from + self.markerStart
    const to = from + self.digits.length
    event.preventDefault()
    view.focus()
    view.dispatch({
      selection: EditorSelection.range(from, to),
      userEvent: 'select.pointer',
    })
    return true
  },
}))

// 保护字符（见 insertBodyTab）只出现在正文最前面：前面只有空白和引用、列表、待办的标记。
// 别处的零宽字符是用户自己的，不认作保护字符。
const GUARD_LEAD_RE = /^(?:[ \t]*(?:>|(?:[-+*]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?))*[ \t]*$/

function isLeading(doc: Text, pos: number): boolean {
  const line = doc.lineAt(pos)
  return GUARD_LEAD_RE.test(line.text.slice(0, pos - line.from))
}

/** `pos` 处是不是正文最前面、后面紧跟制表符的保护字符。 */
function isTabGuard(doc: Text, pos: number): boolean {
  return doc.sliceString(pos, pos + 2) === QUOTE_TAB_GUARD + '\t' && isLeading(doc, pos)
}

/**
 * 保护字符只为它后面的前导制表符存在。任何编辑（向前删、选区删、剪切、选中后输入）之后：
 * 保护字符后面不再是制表符，或者前面写进了正文、制表符不再是前导，就在同一笔事务里删掉它；
 * 保护字符被删了而原来的前导制表符还剩，就在剩下的制表符前补回。
 * 撤销、重做不经过这里，直接回到记录的原文。
 */
const tabGuardFilter = EditorState.transactionFilter.of(tr => {
  if (!tr.docChanged) return tr
  const { changes, newDoc } = tr
  const oldDoc = tr.startState.doc
  const guards = new Set<number>()
  changes.iterChangedRanges((fromA, toA) => {
    // 受影响的保护字符：被删到的、制表符被删或被插开的（紧挨在改动左边），
    // 以及同一行里改动之后的（前面写进正文，就不再是前导）。
    const from = Math.max(0, fromA - 1)
    const text = oldDoc.sliceString(from, oldDoc.lineAt(toA).to)
    for (let i = text.indexOf(QUOTE_TAB_GUARD); i >= 0; i = text.indexOf(QUOTE_TAB_GUARD, i + 1)) {
      if (isTabGuard(oldDoc, from + i)) guards.add(from + i)
    }
  })
  const fixes: ChangeSpec[] = []
  for (const g of guards) {
    if (changes.mapPos(g, 1, MapMode.TrackAfter) !== null) {
      const at = changes.mapPos(g, 1)
      if (!isTabGuard(newDoc, at)) fixes.push({ from: at, to: at + 1 })
      continue
    }
    for (let tab = g + 1; oldDoc.sliceString(tab, tab + 1) === '\t'; tab++) {
      if (changes.mapPos(tab, 1, MapMode.TrackAfter) === null) continue
      const at = changes.mapPos(tab, 1)
      if (newDoc.sliceString(at - 1, at) !== QUOTE_TAB_GUARD && isLeading(newDoc, at)) fixes.push({ from: at, insert: QUOTE_TAB_GUARD })
      break
    }
  }
  return fixes.length ? [tr, { changes: fixes, sequential: true }] : tr
})

const hiddenTabGuard = Decoration.replace({})
const tabGuardUnit = Decoration.mark({})

interface TabGuardRanges { hidden: DecorationSet, atomic: DecorationSet }

function tabGuardRanges(view: EditorView): TabGuardRanges {
  const hidden = new RangeSetBuilder<Decoration>()
  const atomic = new RangeSetBuilder<Decoration>()
  const { state } = view
  for (const { from, to } of view.visibleRanges) {
    const text = state.doc.sliceString(from, to)
    for (let i = text.indexOf(QUOTE_TAB_GUARD + '\t'); i >= 0; i = text.indexOf(QUOTE_TAB_GUARD + '\t', i + 2)) {
      const at = from + i
      if (!isLeading(state.doc, at)) continue
      hidden.add(at, at + 1, hiddenTabGuard)
      // 引用的隐藏前缀已经连保护字符一起跳过，光标停在制表符前；再叠一段原子区间会和前缀连成一片，
      // 退格时把引用标记一起删掉。
      if (renderedLinePrefix(state, state.doc.lineAt(at)) <= at) atomic.add(at, at + 2, tabGuardUnit)
    }
  }
  return { hidden: hidden.finish(), atomic: atomic.finish() }
}

/**
 * 前导制表符的保护字符不占位置。它和后面的制表符对光标和删除是一个整体：
 * 光标不停在两者之间，退格、向前删除都连同制表符一起处理。
 */
const tabGuardPlugin = ViewPlugin.fromClass(class {
  ranges: TabGuardRanges
  constructor(view: EditorView) { this.ranges = tabGuardRanges(view) }
  update(update: ViewUpdate) {
    // 引用前缀是否连保护字符一起隐藏要看语法树，树补完时也重算。
    if (update.docChanged || update.viewportChanged || syntaxTree(update.startState) !== syntaxTree(update.state)) {
      this.ranges = tabGuardRanges(update.view)
    }
  }
}, {
  decorations: plugin => plugin.ranges.hidden,
  provide: plugin => EditorView.atomicRanges.of(view => view.plugin(plugin)?.ranges.atomic ?? Decoration.none),
})

export const listInput: Extension = [
  // 比特殊字符标记优先：否则零宽保护字符会被画成红点。
  Prec.highest(tabGuardPlugin),
  tabGuardFilter,
  selectOrderedMarkOnDoubleClick,
  strippedItemField,
  Prec.highest(keymap.of([{ key: 'Backspace', run: unindentStrippedItem }])),
  Prec.high(keymap.of([
    { key: 'Enter', run: handleEnter },
    { key: 'Shift-Enter', run: handleShiftEnter },
    { key: 'Backspace', run: deleteTaskBox },
    { key: 'Backspace', run: (view) => joinContainerCode(view, -1) },
    { key: 'Backspace', run: deleteAtLineStart },
    { key: 'Backspace', run: deleteSpaceBackward },
    { key: 'Backspace', run: view => !view.state.readOnly && !view.composing && deleteMarkupBackward(view) },
    { key: 'Delete', run: (view) => joinContainerCode(view, 1) },
    { key: 'Delete', run: deleteNextLinePrefix },
    { key: 'Tab', run: (view) => handleTab(view, 1) },
    { key: 'Shift-Tab', run: (view) => handleTab(view, -1) },
    { key: 'Home', run: (view) => moveRenderedLineStart(view, false) },
    { key: 'Shift-Home', run: (view) => moveRenderedLineStart(view, true) },
    { mac: 'Cmd-ArrowLeft', run: (view) => moveRenderedLineStart(view, false) },
    { mac: 'Shift-Cmd-ArrowLeft', run: (view) => moveRenderedLineStart(view, true) },
    { key: 'ArrowLeft', run: moveRenderedLeft },
    { key: 'Ctrl-ArrowLeft', mac: 'Alt-ArrowLeft', run: moveRenderedLeft },
  ])),
]
