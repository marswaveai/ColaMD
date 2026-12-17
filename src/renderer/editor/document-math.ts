// 整篇文档里哪几段是公式：渲染、右键「复制 LaTeX」、插入脚注、行内格式都认同一份结果。
//
// 规则和渲染一致：代码、属性区里的 `$` 不算；表格外排除整张表扫描，表格内逐格独立扫描，
// 公式不跨 `|` 格线配对。块公式 `$$…$$` 可以跨空行，所以只能整篇扫，不能只看光标附近一段。
// 同一版文档（同一棵语法树）只扫一次，菜单、命令之间共用。

import { ensureSyntaxTree, language, syntaxTree, syntaxTreeAvailable, type Language } from '@codemirror/language'
import type { EditorState, Text } from '@codemirror/state'
import type { Tree } from '@lezer/common'
import { unescapeTablePipes } from '../../shared/markdown-tables'
import { excludedRanges, frontmatterRange, hasMathDelimiter, scanMath, type Excluded, type MathRange } from './math-scan'

export function collectTableBounds(tree: Tree, front: Excluded | null): { tables: Excluded[]; cells: Excluded[] } {
  const tables: Excluded[] = []
  const cells: Excluded[] = []
  tree.iterate({
    enter: (node) => {
      if (front && node.from >= front.from && node.to <= front.to && node.name !== 'Document') return false
      if (node.name === 'Table') {
        tables.push({ from: node.from, to: node.to })
      } else if (node.name === 'TableCell') {
        cells.push({ from: node.from, to: node.to })
        return false
      }
    },
  })
  return { tables, cells }
}

// 语法树按起点有序，但属性区和代码可能重叠。先合并，随后按终点二分。
export function mergedExclusions(ranges: Excluded[]): Excluded[] {
  const result: Excluded[] = []
  for (const range of ranges) {
    const last = result.at(-1)
    if (last && range.from <= last.to) last.to = Math.max(last.to, range.to)
    else result.push({ ...range })
  }
  return result
}

export function scanDocumentMath(
  text: string, excluded: Excluded[], tables: Excluded[], cells: Excluded[],
): MathRange[] {
  if (!tables.length) return scanMath(text, excluded)
  // 表格屏蔽只影响定界符识别，外层跨行公式的正文仍取自原文。
  // 渲染时外层替换会盖住表格及其公式。
  // 未被外层公式覆盖的单元格独立配对，定界符不能跨格。
  const outer = scanMath(text, [...excluded, ...tables])
  const out = outer.slice()
  const blocked = mergedExclusions([...excluded].sort((a, b) => a.from - b.from))
  let exclusion = 0
  let formula = 0
  for (const cell of [...cells].sort((a, b) => a.from - b.from)) {
    const slice = text.slice(cell.from, cell.to)
    if (!hasMathDelimiter(slice)) continue
    while (formula < outer.length && outer[formula].to <= cell.from) formula++
    if (formula < outer.length && outer[formula].from < cell.to) continue
    while (exclusion < blocked.length && blocked[exclusion].to <= cell.from) exclusion++
    const local: Excluded[] = []
    for (let i = exclusion; i < blocked.length && blocked[i].from < cell.to; i++) {
      const range = blocked[i]
      local.push({ from: Math.max(range.from, cell.from) - cell.from, to: Math.min(range.to, cell.to) - cell.from })
    }
    const inner = scanMath(slice, local)
    for (const r of inner) {
      // 格内的 `\|` 是表格层的转义，交给 KaTeX 前按 GFM 还原，否则会画成 ‖。
      out.push({ from: cell.from + r.from, to: cell.from + r.to, code: unescapeTablePipes(r.code), block: false })
    }
  }
  out.sort((a, b) => a.from - b.from)
  return out
}

/** 给定全文和语法树算公式区间（渲染层自己已经有全文和树时直接用这个）。 */
export function mathInText(text: string, tree: Tree): MathRange[] {
  return scanTreeMath(text.slice(0, tree.length), tree)
}

function scanTreeMath(text: string, tree: Tree): MathRange[] {
  if (!hasMathDelimiter(text)) return []
  const { tables, cells } = collectTableBounds(tree, frontmatterRange(text))
  return scanDocumentMath(text, excludedRanges(text, tree), tables, cells)
}

const delimiters = new WeakMap<Text, boolean>()
const completeTrees = new WeakMap<Text, Map<Language, Tree>>()
const attempted = new WeakSet<EditorState>()
const PARSE_BUDGET_MS = 20
const DELIMITER_CHUNK_SIZE = 65536

function containsMathDelimiter(doc: Text): boolean {
  const known = delimiters.get(doc)
  if (known !== undefined) return known
  // 分段探测，避免为无公式的长文档拼接全文。多读一个字符可识别跨分段的 \( 和 \[。
  for (let from = 0; from < doc.length; from += DELIMITER_CHUNK_SIZE) {
    if (hasMathDelimiter(doc.sliceString(from, from + DELIMITER_CHUNK_SIZE + 1))) {
      delimiters.set(doc, true)
      return true
    }
  }
  delimiters.set(doc, false)
  return false
}

const cache = new WeakMap<Text, WeakMap<Tree, MathRange[]>>()

/**
 * 同一版文档、同一棵树只扫一次。树没解析完（长文档超时）时只扫树覆盖到的前缀：
 * 没解析的部分分不清是不是代码，按正文扫会让文末代码块里的 `$$` 和开头配成公式。
 * 渲染层已经有全文时可传入 scan 复用它收集的排除区间。
 */
export function cachedDocumentMath(doc: Text, tree: Tree, scan?: () => MathRange[]): MathRange[] {
  let trees = cache.get(doc)
  if (!trees) cache.set(doc, trees = new WeakMap())
  const cached = trees.get(tree)
  if (cached) return cached
  const ranges = tree.length < doc.length
    ? scanTreeMath(doc.sliceString(0, tree.length), tree)
    : scan?.() ?? mathInText(doc.toString(), tree)
  trees.set(tree, ranges)
  return ranges
}

/** 整篇的公式区间。树没解析完时先给 20ms 补完；补不完就用已解析部分，等编辑器后台解析完再算。 */
export function documentMath(state: EditorState): MathRange[] {
  const { doc } = state
  const current = syntaxTree(state)
  if (current.length >= doc.length) return cachedDocumentMath(doc, current)
  if (!containsMathDelimiter(doc)) return []
  const activeLanguage = state.facet(language)
  if (!activeLanguage) return cachedDocumentMath(doc, current)
  let complete = completeTrees.get(doc)?.get(activeLanguage)
  // 一次菜单查询会多次传入同一个 state：超时一次后就用已发布的树，不每次都再耗预算
  if (!complete && (!attempted.has(state) || syntaxTreeAvailable(state, doc.length))) {
    attempted.add(state)
    const parsed = ensureSyntaxTree(state, doc.length, PARSE_BUDGET_MS)
    if (parsed) {
      complete = parsed
      let trees = completeTrees.get(doc)
      if (!trees) completeTrees.set(doc, trees = new Map())
      trees.set(activeLanguage, parsed)
    }
  }
  return cachedDocumentMath(doc, complete ?? current)
}

/** 位置落在哪个公式里（含两端定界符）。区间按起点有序，二分查找。 */
export function mathRangeAt(state: EditorState, pos: number): MathRange | null {
  const ranges = documentMath(state)
  let lo = 0
  let hi = ranges.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const range = ranges[mid]
    if (range.to < pos) lo = mid + 1
    else if (range.from > pos) hi = mid - 1
    else return range
  }
  return null
}
