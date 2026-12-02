import { EditorSelection, Prec, type ChangeSpec, type EditorState, type Extension, type TransactionSpec } from '@codemirror/state'
import { isolateHistory } from '@codemirror/commands'
import { ensureSyntaxTree } from '@codemirror/language'
import type { SyntaxNode } from '@lezer/common'
import { EditorView, keymap } from '@codemirror/view'
import { frontmatterRange } from './math-scan'
import { cellSelection, currentCell, rowEscapePositions, rowText, readTable, type MarkdownTable, type TableRow } from './table-editing'

export type TableAlign = 'left' | 'center' | 'right'
export type TableCommandId =
  | 'rowAbove' | 'rowBelow' | 'columnLeft' | 'columnRight'
  | 'alignLeft' | 'alignCenter' | 'alignRight'
  | 'moveRowUp' | 'moveRowDown' | 'moveColumnLeft' | 'moveColumnRight'
  | 'deleteRows' | 'deleteColumns' | 'deleteTable' | 'formatSource'

export interface TableMenuState {
  selectedRows: number
  selectedColumns: number
  align: TableAlign | null
  enabled: Record<TableCommandId, boolean>
}

/** 位置所在的整张表格：先把语法树解析到表格之后一行（惰性解析可能截断表格）。右键菜单和表格命令共用。 */
export function commandTable(state: EditorState, pos: number): MarkdownTable | null {
  if (pos < 0 || pos > state.doc.length) return null
  if (state.sliceDoc(0, 3) === '---') {
    const front = frontmatterRange(state.doc.toString())
    if (front && pos < front.to) return null
  }
  const line = state.doc.lineAt(pos).number
  let upto = state.doc.line(Math.min(line + 2, state.doc.lines)).to
  let span = 32
  for (;;) {
    const tree = ensureSyntaxTree(state, upto)
    if (!tree) return null
    let node: SyntaxNode | null = null
    for (const side of [-1, 1] as const) {
      node = tree.resolveInner(pos, side)
      while (node && node.name !== 'Table') node = node.parent
      if (node) break
    }
    if (!node) return null
    const last = state.doc.lineAt(node.to).number
    if (tree.length >= state.doc.length || (last < state.doc.lines && tree.length >= state.doc.line(last + 1).to)) {
      return readTable(state, node)
    }
    // 惰性解析可能把表格截断在解析边界。至少看到下一整行后才执行结构命令。
    upto = state.doc.line(Math.min(last + span, state.doc.lines)).to
    span *= 2
  }
}

function columnAt(row: TableRow, pos: number, width: number): number {
  const found = row.cells.findIndex(cell => pos < cell.to || pos === cell.end)
  return Math.min(width - 1, found < 0 ? row.cells.length - 1 : found)
}

function tableSelection(state: EditorState, pos?: number) {
  const main = state.selection.main
  const keepSelection = pos === undefined || state.selection.ranges.some(range => range.from <= pos && pos <= range.to)
  const head = keepSelection ? main.head : pos!
  const table = commandTable(state, head)
  if (!table) return null

  const ranges = keepSelection ? state.selection.ranges : [{ from: head, to: head }]
  const rows = new Set<number>()
  const columns = new Set<number>()
  const width = table.align.length
  const rowAt = (at: number) => Math.max(0, table.rows.findLastIndex(row => row.from <= at))
  const sourceRow = (at: number, row: number) => at >= table.delimiter.from && at <= table.delimiter.to
    ? table.delimiter : table.rows[row]
  const active = keepSelection && main.empty ? currentCell(state) : null
  const inside = keepSelection && main.head > main.anchor ? head - 1 : head
  const row = rowAt(inside)
  const column = active?.table.from === table.from && sourceRow(inside, row) !== table.delimiter
    ? active.column : columnAt(sourceRow(inside, row), inside, width)

  for (const range of ranges) {
    if (range.from < table.from || range.to > table.to) return null
    if (range.from === range.to) {
      const index = rowAt(range.from)
      rows.add(index)
      columns.add(range.from === head ? column : columnAt(sourceRow(range.from, index), range.from, width))
      continue
    }
    // CodeMirror 选区右端不包含在内。下一行行首和下一格边界都不多算一格。
    let visibleRow = false
    for (let index = rowAt(range.from); index < table.rows.length; index++) {
      const target = table.rows[index]
      if (target.from >= range.to) break
      if (range.from > target.to) continue
      rows.add(index)
      visibleRow = true
      const first = target.cells.findIndex(cell => range.from < cell.to)
      const last = target.cells.findIndex(cell => range.to <= cell.to)
      for (let col = Math.min(width - 1, first < 0 ? target.cells.length - 1 : first);
        col <= (last < 0 ? width - 1 : Math.min(last, width - 1)); col++) columns.add(col)
    }
    const delimiter = table.delimiter
    // 跨过分隔行时按可见单元格计列；选区只覆盖分隔行时直接操作它的列。
    if (!visibleRow && range.from < delimiter.to && range.to > delimiter.from) {
      rows.add(0)
      delimiter.cells.forEach((cell, col) => {
        if (range.from < cell.to && range.to > cell.from) columns.add(col)
      })
    }
  }
  if (!rows.size || !columns.size) return null
  return { table, row, column, rows: [...rows].sort((a, b) => a - b), columns: [...columns].sort((a, b) => a - b) }
}

function menuState(state: EditorState, selection: NonNullable<ReturnType<typeof tableSelection>>) {
  const { table, rows, columns } = selection
  const firstRow = rows[0], lastRow = rows.at(-1)!
  const firstColumn = columns[0], lastColumn = columns.at(-1)!
  // 不连续的行或列分别移动一格，边界判断只需看最外侧。
  const align = table.align[firstColumn] as TableAlign
  const writable = !state.readOnly
  return {
    selectedRows: rows.length,
    selectedColumns: columns.length,
    align: columns.every(column => table.align[column] === align) ? align : null,
    enabled: {
      rowAbove: writable && firstRow > 0,
      rowBelow: writable,
      columnLeft: writable,
      columnRight: writable,
      alignLeft: writable,
      alignCenter: writable,
      alignRight: writable,
      moveRowUp: writable && firstRow > 1,
      moveRowDown: writable && firstRow > 0 && lastRow < table.rows.length - 1,
      moveColumnLeft: writable && firstColumn > 0,
      moveColumnRight: writable && lastColumn < table.align.length - 1,
      deleteRows: writable && firstRow > 0,
      deleteColumns: writable && columns.length < table.align.length,
      deleteTable: writable,
    },
  }
}

/** pos 省略时用主选区。光标或选区不在表格里返回 null。 */
export function tableMenuState(state: EditorState, pos?: number): TableMenuState | null {
  const selection = tableSelection(state, pos)
  if (!selection) return null
  const menu = menuState(state, selection)
  return { ...menu, enabled: { ...menu.enabled, formatSource: !state.readOnly && sourceFormatNeeded(state, selection.table) } }
}

/** 返回包含引用或列表前缀的表格源码。 */
export function tableMarkdown(state: EditorState, pos = state.selection.main.head): string | null {
  const table = commandTable(state, pos)
  return table ? state.sliceDoc(state.doc.lineAt(table.from).from, table.to) : null
}

// JavaScript 没有东亚宽度属性。区间取自 https://www.unicode.org/Public/17.0.0/ucd/EastAsianWidth.txt 的 W/F。
const wideCharacter = new RegExp(
  '[' +
  '\\u1100-\\u115F\\u231A-\\u231B\\u2329-\\u232A\\u23E9-\\u23EC\\u23F0\\u23F3\\u25FD-\\u25FE\\u2614-\\u2615\\u2630-\\u2637' +
  '\\u2648-\\u2653\\u267F\\u268A-\\u268F\\u2693\\u26A1\\u26AA-\\u26AB\\u26BD-\\u26BE\\u26C4-\\u26C5\\u26CE\\u26D4\\u26EA' +
  '\\u26F2-\\u26F3\\u26F5\\u26FA\\u26FD\\u2705\\u270A-\\u270B\\u2728\\u274C\\u274E\\u2753-\\u2755\\u2757\\u2795-\\u2797' +
  '\\u27B0\\u27BF\\u2B1B-\\u2B1C\\u2B50\\u2B55\\u2E80-\\u2E99\\u2E9B-\\u2EF3\\u2F00-\\u2FD5\\u2FF0-\\u303E\\u3041-\\u3096' +
  '\\u3099-\\u30FF\\u3105-\\u312F\\u3131-\\u318E\\u3190-\\u31E5\\u31EF-\\u321E\\u3220-\\u3247\\u3250-\\uA48C\\uA490-\\uA4C6' +
  '\\uA960-\\uA97C\\uAC00-\\uD7A3\\uF900-\\uFAFF\\uFE10-\\uFE19\\uFE30-\\uFE52\\uFE54-\\uFE66\\uFE68-\\uFE6B\\uFF01-\\uFF60' +
  '\\uFFE0-\\uFFE6\\u{16FE0}-\\u{16FE4}\\u{16FF0}-\\u{16FF6}\\u{17000}-\\u{18CD5}\\u{18CFF}-\\u{18D1E}' +
  '\\u{18D80}-\\u{18DF2}\\u{1AFF0}-\\u{1AFF3}\\u{1AFF5}-\\u{1AFFB}\\u{1AFFD}-\\u{1AFFE}\\u{1B000}-\\u{1B122}\\u{1B132}' +
  '\\u{1B150}-\\u{1B152}\\u{1B155}\\u{1B164}-\\u{1B167}\\u{1B170}-\\u{1B2FB}\\u{1D300}-\\u{1D356}\\u{1D360}-\\u{1D376}' +
  '\\u{1F004}\\u{1F0CF}\\u{1F18E}\\u{1F191}-\\u{1F19A}\\u{1F200}-\\u{1F202}\\u{1F210}-\\u{1F23B}\\u{1F240}-\\u{1F248}' +
  '\\u{1F250}-\\u{1F251}\\u{1F260}-\\u{1F265}\\u{1F300}-\\u{1F320}\\u{1F32D}-\\u{1F335}\\u{1F337}-\\u{1F37C}' +
  '\\u{1F37E}-\\u{1F393}\\u{1F3A0}-\\u{1F3CA}\\u{1F3CF}-\\u{1F3D3}\\u{1F3E0}-\\u{1F3F0}\\u{1F3F4}\\u{1F3F8}-\\u{1F43E}' +
  '\\u{1F440}\\u{1F442}-\\u{1F4FC}\\u{1F4FF}-\\u{1F53D}\\u{1F54B}-\\u{1F54E}\\u{1F550}-\\u{1F567}\\u{1F57A}' +
  '\\u{1F595}-\\u{1F596}\\u{1F5A4}\\u{1F5FB}-\\u{1F64F}\\u{1F680}-\\u{1F6C5}\\u{1F6CC}\\u{1F6D0}-\\u{1F6D2}' +
  '\\u{1F6D5}-\\u{1F6D8}\\u{1F6DC}-\\u{1F6DF}\\u{1F6EB}-\\u{1F6EC}\\u{1F6F4}-\\u{1F6FC}\\u{1F7E0}-\\u{1F7EB}\\u{1F7F0}' +
  '\\u{1F90C}-\\u{1F93A}\\u{1F93C}-\\u{1F945}\\u{1F947}-\\u{1F9FF}\\u{1FA70}-\\u{1FA7C}\\u{1FA80}-\\u{1FA8A}' +
  '\\u{1FA8E}-\\u{1FAC6}\\u{1FAC8}\\u{1FACD}-\\u{1FADC}\\u{1FADF}-\\u{1FAEA}\\u{1FAEF}-\\u{1FAF8}\\u{20000}-\\u{2FFFD}' +
  '\\u{30000}-\\u{3FFFD}' + ']', 'u',
)
const emojiGrapheme = /^\p{RGI_Emoji}$/v
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const zeroWidth = /[\p{Mark}\p{Default_Ignorable_Code_Point}\p{Format}]/gu

// 与 base.css 的 #source-editor 和 editor-preview.css 的 tab-size 保持一致。
const SOURCE_TAB_WIDTH = 2

function displayWidth(text: string, start: number): number {
  if (/^[ -~]*$/.test(text)) return text.length
  let column = start
  for (const { segment } of graphemes.segment(text)) {
    if (segment === '\t') {
      column += SOURCE_TAB_WIDTH - column % SOURCE_TAB_WIDTH
    } else {
      const visible = segment.replace(zeroWidth, '')
      if (visible) column += emojiGrapheme.test(segment) || wideCharacter.test(visible) ? 2 : 1
    }
  }
  return column - start
}

function sourceCells(state: EditorState, row: TableRow): string[] {
  const cells = row.cells.map(cell => state.sliceDoc(cell.start, cell.end))
  const last = row.cells.at(-1)!
  // 行尾竖线后只有空白时，解析出的最后一段是外边框之后的留白。
  if (!row.trailing && last.left > last.from && !cells.at(-1)) cells.pop()
  return cells
}

const sourceFormatNeededCache = new WeakMap<MarkdownTable, boolean>()

function sourceRows(table: MarkdownTable): TableRow[] {
  return [table.rows[0], table.delimiter, ...table.rows.slice(1)]
}

/** 对齐外边框只在原前缀之后补空格。补齐会拆开表格时，整张表保留原样。 */
function sourcePadding(state: EditorState, table: MarkdownTable, rows: TableRow[]): number[] | null {
  let max = 0
  const first = state.doc.lineAt(table.from)
  const lines = state.doc.iterLines(first.number)
  let start = first.from
  const columns = rows.map(row => {
    const text = lines.next().value
    const width = displayWidth(text.slice(0, row.from - start), 0)
    start += text.length + 1
    max = Math.max(max, width)
    return width
  })
  const padding = columns.map(column => max - column)
  const changes = rows.flatMap((row, index) => padding[index] ? [{ from: row.from, insert: ' '.repeat(padding[index]) }] : [])
  if (changes.length) {
    const next = state.update({ changes, filter: false })
    const updated = commandTable(next.state, next.changes.mapPos(table.from, 1))
    if (!updated || updated.rows.length !== table.rows.length || updated.align.length !== table.align.length
      || updated.to !== next.changes.mapPos(table.to, 1)) return null
  }
  return padding
}

/** 先求列宽；菜单逐行比对，可在首个差异处返回。执行时才收集要改的行。 */
function* sourceFormatRows(state: EditorState, table: MarkdownTable, rows: TableRow[], padding: number[]) {
  const cells = rows.map(row => sourceCells(state, row))
  const markers = cells[1].map(value => ({ left: value.startsWith(':') ? ':' : '', right: value.endsWith(':') ? ':' : '' }))
  const columnCount = cells.reduce((max, row) => Math.max(max, row.length), markers.length)
  const first = state.doc.lineAt(rows[0].from)
  let column = displayWidth(state.sliceDoc(first.from, rows[0].from), 0) + padding[0] + 2
  const columns = []
  for (let col = 0; col < columnCount; col++) {
    const marker = markers[col]
    let width = marker ? 3 + marker.left.length + marker.right.length : 0
    for (let index = 0; index < cells.length; index++) {
      const value = cells[index][col]
      if (index !== 1 && value) width = Math.max(width, displayWidth(value, column))
    }
    columns.push({ column, width })
    column += width + 3
  }

  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]
    let text = ' '.repeat(padding[index]) + '|'
    const count = Math.max(markers.length, cells[index].length)
    for (let col = 0; col < count; col++) {
      const { column, width } = columns[col]
      const marker = markers[col]
      if (index === 1 && marker) {
        text += ' ' + marker.left + '-'.repeat(width - marker.left.length - marker.right.length) + marker.right + ' |'
        continue
      }
      const value = cells[index][col] ?? ''
      const align = table.align[col]
      let measured = displayWidth(value, column)
      const space = width - measured
      let left = align === 'right' ? space : align === 'center' ? Math.floor(space / 2) : 0
      if (space && (align === 'right' || align === 'center') && value.includes('\t')) {
        // 内容结束列随左留白单调不减，居中时右留白至少和左留白一样多。
        let low = 0, high = width
        while (low < high) {
          const candidate = Math.ceil((low + high) / 2)
          const end = candidate + displayWidth(value, column + candidate)
          if (end + (align === 'center' ? candidate : 0) <= width) low = candidate
          else high = candidate - 1
        }
        left = low
        measured = displayWidth(value, column + left)
      }
      text += ' ' + ' '.repeat(left) + value + ' '.repeat(width - left - measured) + ' |'
    }
    if (text !== state.sliceDoc(row.from, row.to)) yield { from: row.from, to: row.to, insert: text }
  }
}

function sourceFormatNeeded(state: EditorState, table: MarkdownTable): boolean {
  const cached = sourceFormatNeededCache.get(table)
  if (cached !== undefined) return cached
  const rows = sourceRows(table)
  const padding = sourcePadding(state, table, rows)
  // 缺少外边框或需要补齐前缀时，无须计算格内留白也能确定存在差异。
  const needed = padding !== null && (
    padding.some(Boolean) || rows.some(row => !row.trailing || state.sliceDoc(row.from, row.from + 2) !== '| '
      || state.sliceDoc(row.to - 2, row.to) !== ' |')
    || !sourceFormatRows(state, table, rows, padding).next().done
  )
  sourceFormatNeededCache.set(table, needed)
  return needed
}

function formatSource(state: EditorState, table: MarkdownTable): TransactionSpec | null {
  const rows = sourceRows(table)
  const padding = sourcePadding(state, table, rows)
  if (!padding) return null
  const changes = [...sourceFormatRows(state, table, rows, padding)]
  if (!changes.length) return null

  // 执行时从改后的表格取光标位置和亲和性。菜单状态只比较源码行。
  const next = state.update({ changes, filter: false })
  const updated = commandTable(next.state, next.changes.mapPos(table.from, -1) + padding[0])
  if (!updated || updated.rows.length !== table.rows.length) return null
  const nextRows = sourceRows(updated)
  const rowAt = (pos: number) => rows.findIndex(row => row.to >= pos)
  const mapCell = (index: number, pos: number, side: number) => {
    const row = rows[index]
    const col = columnAt(row, side < 0 ? Math.max(row.from, pos - 1) : pos, nextRows[index].cells.length)
    const cell = row.cells[col]
    const offset = Math.max(0, Math.min(cell.end - cell.start, pos - cell.start))
    return { col, offset }
  }
  const mapPos = (pos: number, side: number) => {
    const index = rowAt(pos)
    if (index < 0 || pos < rows[index].from) return next.changes.mapPos(pos, side)
    const { col, offset } = mapCell(index, pos, side)
    const target = nextRows[index].cells[col]
    return Math.min(target.end, target.start + offset)
  }
  const main = state.selection.main
  let caret: TransactionSpec | undefined
  if (main.empty) {
    const index = rowAt(main.head)
    if (index >= 0 && index !== 1 && main.head >= rows[index].from) {
      const active = currentCell(state)
      const { col, offset } = mapCell(index, main.head, 1)
      const column = active && !active.cell ? active.column : col
      const row = index === 0 ? 0 : index - 1
      caret = cellSelection(next.state, updated, row, column, offset)
    }
  }
  const selection = EditorSelection.create(state.selection.ranges.map(range => {
    if (range.empty) {
      if (range === main && caret?.selection instanceof EditorSelection) return caret.selection.main
      return EditorSelection.cursor(mapPos(range.head, 1), range.assoc, range.bidiLevel ?? undefined, range.goalColumn)
    }
    const from = mapPos(range.from, 1), to = mapPos(range.to, -1)
    return range.anchor < range.head ? EditorSelection.range(from, to) : EditorSelection.range(to, from)
  }), state.selection.mainIndex)
  return { changes, selection, effects: caret?.effects }
}

function moveIndices(length: number, selected: number[], direction: -1 | 1): number[] {
  const order = Array.from({ length }, (_, index) => index)
  const moving = direction < 0 ? selected : [...selected].reverse()
  for (const index of moving) {
    const next = index + direction
    const neighbor = order[next]
    order[next] = order[index]
    order[index] = neighbor
  }
  return order
}

// 以格内原始字节为单位重排。短行只在目标列需要占位时补格，超出表头的原有格照样保留。
function columnChange(state: EditorState, row: TableRow, order: number[], width: number, marker: string, delimiter: boolean): ChangeSpec {
  const cells = row.cells.map(cell => state.sliceDoc(cell.left, cell.right))
  const source = state.sliceDoc(row.from, row.to)
  const leading = source.startsWith('|')
  // 右边框之后的空白属于行尾，不是额外的一格。
  const tail = !row.trailing && cells.length > 1 && /^[ \t]*$/.test(cells.at(-1)!) ? cells.pop()! : ''
  const trailing = row.trailing || tail.length > 0
  const reordered = order.map(index => index < 0 ? marker : cells[index])
  const extra = cells.slice(width)
  if (extra.length) reordered.push(...extra)
  while (reordered.length > 1 && reordered.at(-1) === undefined) reordered.pop()
  // 行首尾的空格只在有外侧竖线时才会被解析成单元格。
  const first = reordered[0] ?? ''
  const last = reordered.at(-1) ?? ''
  const startsBlock = /^[ \t]|^(?:>|#{1,6}(?:[ \t]|$)|(?:[-+*]|\d{1,9}[.)])[ \t]|\x60{3,}|~{3,}|<|\[[^\]]+\]:)/.test(first)
  const left = leading || !first.trim() || (!delimiter && startsBlock)
  const right = trailing || !last.trim() || reordered.length === 1
  let result = left ? '|' : ''
  const pipes = left ? [0] : []
  reordered.forEach((cell, index) => {
    const raw = cell ?? ' '
    result += raw
    if (right || index < reordered.length - 1) {
      // 原来在行尾的反斜杠移到分隔符前时，用空格隔开。
      if (/(?<!\\)(?:\\\\)*\\$/.test(raw)) result += ' '
      pipes.push(result.length)
      result += '|'
    }
  })
  result += tail
  const escapes = delimiter ? [] : rowEscapePositions(result, pipes)
  for (const pos of escapes?.reverse() ?? []) result = result.slice(0, pos) + '\\' + result.slice(pos)

  let start = 0, end = source.length, nextEnd = result.length
  while (start < end && source[start] === result[start]) start++
  while (end > start && nextEnd > start && source[end - 1] === result[nextEnd - 1]) {
    end--
    nextEnd--
  }
  return { from: row.from + start, to: row.from + end, insert: result.slice(start, nextEnd) }
}

function siblingBlock(node: SyntaxNode, direction: 'prevSibling' | 'nextSibling'): SyntaxNode | null {
  let sibling = node[direction]
  while (sibling && (sibling.name === 'QuoteMark' || sibling.name === 'ListMark')) sibling = sibling[direction]
  return sibling
}

function removeTable(state: EditorState, table: MarkdownTable): TransactionSpec | null {
  const doc = state.doc
  // 越过分隔行，让语法树能区分同一容器的后续块和相邻容器。
  let lookahead = doc.lineAt(table.to).number
  while (lookahead < doc.lines && /^[ \t>]*$/.test(doc.line(++lookahead).text)) {}
  const tree = ensureSyntaxTree(state, doc.line(lookahead).to, 100)
  let block: SyntaxNode | null = tree?.resolveInner(table.from, 1) ?? null
  while (block && block.name !== 'Table') block = block.parent
  if (!block?.parent) return null

  let before = siblingBlock(block, 'prevSibling'), after = siblingBlock(block, 'nextSibling')
  // 仅含这张表的容器一起删除。还有其他块或列表项时，保留容器。
  while (!before && !after && block.parent && block.parent.name !== 'Document') {
    block = block.parent
    before = siblingBlock(block, 'prevSibling')
    after = siblingBlock(block, 'nextSibling')
  }
  const container = block.parent
  const first = doc.lineAt(block.from), last = doc.lineAt(block.to)
  const previous = before ? doc.lineAt(before.to) : null
  const following = after ? doc.lineAt(after.from) : null
  let from = first.from, to = last.to
  let insert = ''

  const mark = container?.name === 'ListItem' ? container.getChild('ListMark') : null
  if (mark && mark.from >= first.from && mark.to <= block.from && following) {
    // 后续正文仍属于这个列表项，列表标记需要留在原处。
    from = mark.to
    to = following.from
    insert = '\n'
  } else if (previous && following) {
    to = following.from
    if (previous.number + 1 === first.number) {
      // 前面没有分隔行时优先沿用后面的分隔。列表项之间可以紧邻。
      to = last.number + 1 < following.number ? doc.line(last.number + 1).from : following.from
      if (to === following.from && block.name !== 'ListItem') {
        const quotePrefix = state.sliceDoc(first.from, block.from).match(/^[ \t>]*>/)?.[0] ?? ''
        insert = quotePrefix + '\n'
      }
    }
  } else if (following) {
    from = container?.name === 'Document' ? 0 : first.from
    to = following.from
  } else if (previous) {
    from = previous.to
    if (container?.name === 'Document' && lookahead === doc.lines) {
      to = doc.length - Number(doc.line(doc.lines).from === doc.length)
    }
  } else if (container?.name === 'Document' && lookahead === doc.lines) {
    from = 0
    to = doc.length
  }
  return { changes: { from, to, insert }, selection: { anchor: from } }
}

/** 不可执行时返回 null。整个命令通过一个事务提交。 */
export function tableCommand(state: EditorState, id: TableCommandId): TransactionSpec | null {
  const selection = tableSelection(state)
  if (!selection || state.readOnly) return null
  const history = { annotations: isolateHistory.of('full'), scrollIntoView: true }
  if (id === 'formatSource') {
    const spec = formatSource(state, selection.table)
    return spec && { ...spec, ...history }
  }
  if (!menuState(state, selection).enabled[id]) return null
  const { table, rows, columns } = selection
  let { row, column } = selection
  const anchor = state.selection.main.head
  let offset = 0
  let changes: ChangeSpec
  if (id === 'deleteTable') {
    const spec = removeTable(state, table)
    return spec && { ...spec, ...history }
  }

  switch (id) {
    case 'rowAbove':
    case 'rowBelow': {
      const after = id === 'rowAbove' ? rows[0] - 1 : rows.at(-1)!
      changes = { from: after === 0 ? table.delimiter.to : table.rows[after].to, insert: '\n' + rowText(state, table) }
      row = after + 1
      column = 0
      break
    }
    case 'deleteRows': {
      changes = rows.map(index => ({
        from: state.doc.lineAt(table.rows[index].from).from - 1,
        to: state.doc.lineAt(table.rows[index].to).to,
      }))
      row = Math.min(rows[0], table.rows.length - rows.length - 1)
      break
    }
    case 'moveRowUp':
    case 'moveRowDown': {
      const direction = id === 'moveRowUp' ? -1 : 1
      const order = moveIndices(table.rows.length, rows, direction)
      changes = table.rows.flatMap((target, index) => {
        const source = table.rows[order[index]]
        return source === target ? [] : [{ from: target.from, to: target.to, insert: state.sliceDoc(source.from, source.to) }]
      })
      offset = anchor - (table.rows[row].cells[column]?.start ?? anchor)
      row = order.indexOf(row)
      break
    }
    case 'alignLeft':
    case 'alignCenter':
    case 'alignRight':
      changes = columns.flatMap(index => {
        const { start, end } = table.delimiter.cells[index]
        const raw = state.sliceDoc(start, end)
        const marks = raw.replace(/:/g, '')
        const insert = id === 'alignRight' ? marks + ':' : ':' + marks + (id === 'alignCenter' ? ':' : '')
        return raw === insert ? [] : [{ from: start, to: end, insert }]
      })
      return { changes, ...history }
    default: {
      const width = table.align.length
      let order = Array.from({ length: width }, (_, index) => index)
      if (id === 'deleteColumns') {
        order = order.filter(index => !columns.includes(index))
        column = Math.min(columns[0], order.length - 1)
      } else if (id === 'columnLeft' || id === 'columnRight') {
        column = id === 'columnLeft' ? columns[0] : columns.at(-1)! + 1
        order.splice(column, 0, -1)
        row = 0
      } else {
        order = moveIndices(width, columns, id === 'moveColumnLeft' ? -1 : 1)
        offset = anchor - (table.rows[row].cells[column]?.start ?? anchor)
        column = order.indexOf(column)
      }
      changes = [...table.rows.map(target => columnChange(state, target, order, width, '  ', false)),
        columnChange(state, table.delimiter, order, width, '---', true)]
    }
  }

  // 候选状态只用来取得新单元格的实际源码位置与光标亲和性。
  const next = state.update({ changes, filter: false })
  const start = next.changes.mapPos(table.from, -1)
  const updated = commandTable(next.state, start)
  if (!updated?.rows[row]) return null
  return { changes, ...cellSelection(next.state, updated, row, column, offset), ...history }
}

export const tableCommandKeymap: Extension = Prec.high(keymap.of([
  { key: 'Alt-ArrowUp', run: view => moveRow(view, 'moveRowUp') },
  { key: 'Alt-ArrowDown', run: view => moveRow(view, 'moveRowDown') },
]))

function moveRow(view: EditorView, id: 'moveRowUp' | 'moveRowDown'): boolean {
  if (!view.state.facet(EditorView.editable)) return false
  const spec = tableCommand(view.state, id)
  if (spec) {
    view.dispatch(spec)
    return true
  }
  // 表内的边界也要拦住默认的整行移动，否则会把分隔行或表头挪走。
  return commandTable(view.state, view.state.selection.main.head) !== null
}
