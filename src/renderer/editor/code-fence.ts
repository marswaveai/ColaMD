// 渲染模式下代码块的收尾围栏只是语法：看不见，光标也不该停进去。
// 收起与原子区间在 live-preview 的装饰层里算；这里管选区落点、删除边界、空代码块的输入和自动补收尾围栏。
import { relocateCursor } from './vertical-cursor'
import { ChangeSet, EditorSelection, EditorState, Prec, StateEffect, StateField, Transaction, type ChangeDesc, type ChangeSpec, type Extension, type Text, type TransactionSpec } from '@codemirror/state'
import { EditorView, keymap } from '@codemirror/view'
import { DocInput, ensureSyntaxTree } from '@codemirror/language'
import { TreeFragment, type ChangedRange, type SyntaxNode, type Tree } from '@lezer/common'
import { closingFence, fencedCodeAt, hiddenFenceTailAt, hiddenFenceTails, renderedLinePrefix, type FenceTail } from './live-preview'
import { continuationPrefix } from './copy-markdown'
import { markdownParser } from './state'
import { excludedRanges, frontmatterRange, scanMath } from './math-scan'
import { hiddenRangeAt } from './paragraph-layout'

/** pos 所在（或紧贴着）的围栏代码块的收尾围栏。 */
function fenceAround(state: EditorState, pos: number): FenceTail | null {
  const fence = fencedCodeAt(state, pos)
  return fence && closingFence(state, fence)
}

/** 光标在块内能停的最后一个位置：最后一行代码的行尾，空代码块是围栏前面。 */
const restOf = (tail: FenceTail): number => tail.empty ? tail.fenceStart : tail.codeEnd

/** pos 是否落在收尾行里光标不该停的那一段（不含块内最后的落点和下一行开头）。 */
function insideTail(tail: FenceTail, pos: number): boolean {
  return pos > restOf(tail) && (pos < tail.atomEnd || (tail.atomEnd === tail.fenceEnd && pos <= tail.fenceEnd))
}

const typingZone = (tail: FenceTail | null, pos: number): boolean => !!tail && pos > tail.fenceStart && pos <= tail.fenceEnd

/**
 * 点击、方向键、End、文末跳转、删除之后的落点挪出收尾行，归到代码最后能停的位置。
 * 只有原来就停在这一行围栏字符后面（亲手敲完收尾围栏还在这一行移动、删字）的保留。
 * 和段落排版的落点修正一样只管用户操作，程序定位的精确位置由调用方负责。
 */
const fenceSelection = EditorState.transactionFilter.of(tr => {
  if (!tr.selection && !tr.docChanged) return tr
  if (!(tr.isUserEvent('select') || tr.isUserEvent('delete'))) return tr
  let changed = false
  const before = tr.startState.selection.main.head
  const typing = fenceAround(tr.startState, before)
  // 豁免只给正在敲的那一条：⌘↓ 之类从这条围栏跳到别的围栏上，照样要挪开。
  const typed = typing && typingZone(typing, before) ? tr.changes.mapPos(typing.fenceStart) : -1
  const ranges = tr.newSelection.ranges.map(range => {
    if (!range.empty) return range
    const tail = fenceAround(tr.state, range.head)
    if (!tail || !insideTail(tail, range.head)) return range
    if (tail.fenceStart === typed && typingZone(tail, range.head)) return range
    changed = true
    return relocateCursor(range, restOf(tail), -1)
  })
  return changed ? [tr, { sequential: true, selection: EditorSelection.create(ranges, tr.newSelection.mainIndex) }] : tr
})

/** 光标正停在某个收尾围栏前（块内最后能停的位置）。 */
function tailAtRest(state: EditorState): FenceTail | null {
  const range = state.selection.main
  if (state.selection.ranges.length !== 1 || !range.empty) return null
  const tail = hiddenFenceTailAt(state, range.head)
  return tail && restOf(tail) === range.head ? tail : null
}

function editable(view: EditorView): boolean {
  return !view.state.readOnly && view.state.facet(EditorView.editable)
}

// 块内最后一个字后面往前删：后面只有看不见的收尾围栏，不能把它删掉或把下一段接进代码。
function deleteForward(view: EditorView): boolean {
  return !view.composing && !!tailAtRest(view.state)
}

/** 光标是不是收尾围栏之后第一个看得见的位置：紧接的下一行开头（越过容器前缀），或块间分隔后面。 */
function tailBefore(state: EditorState, pos: number): FenceTail | null {
  const line = state.doc.lineAt(pos)
  if (line.number === 1) return null
  const direct = hiddenFenceTailAt(state, line.from - 1)
  if (direct && direct.atomEnd === line.from) {
    return pos === line.from || pos === renderedLinePrefix(state, line) ? direct : null
  }
  // 隔着块间分隔：分隔的隐藏区间从收尾行行尾起，终点就是光标。
  const gap = hiddenRangeAt(state, pos - 1)
  if (!gap || gap.to !== pos) return null
  const tail = hiddenFenceTailAt(state, gap.from)
  return tail && tail.fenceEnd === gap.from ? tail : null
}

function deleteBackward(view: EditorView): boolean {
  const { state } = view
  const range = state.selection.main
  if (view.composing || state.selection.ranges.length !== 1 || !range.empty) return false
  const resting = tailAtRest(state)
  if (resting?.empty) {
    // 空代码块里退格：整块撤掉，留下所在容器里的一个空行。
    if (!editable(view)) return true
    view.dispatch({ changes: { from: resting.block, to: resting.fenceEnd }, selection: { anchor: resting.block }, userEvent: 'delete.backward', scrollIntoView: true })
    return true
  }
  const tail = tailBefore(state, range.head)
  if (!tail) return false
  const line = state.doc.lineAt(range.head)
  if (state.sliceDoc(range.head, line.to).trim() !== '') {
    // 下一段开头退格：回到代码末尾，不把正文接到看不见的围栏后面。
    view.dispatch({ selection: EditorSelection.create([EditorSelection.cursor(restOf(tail), -1)]), userEvent: 'select', scrollIntoView: true })
    return true
  }
  // 空段：只撤掉这个空段，围栏留着。紧接的空行在这里删；隔着分隔的交给段落排版。
  if (line.from !== tail.atomEnd) return false
  if (!editable(view)) return true
  view.dispatch({ changes: { from: tail.fenceEnd, to: line.to }, selection: { anchor: restOf(tail) }, userEvent: 'delete.backward', scrollIntoView: true })
  return true
}

/**
 * 收尾围栏收起后看不见，任何输入和删除都不能落在它身上：重做、程序定位留下的光标，扩选到下一段再删，
 * 都可能碰到它。所以在事务这一层统一保护，不靠逐个按键拦。
 *
 * - 落在围栏里的输入挪到代码末尾；空代码块的那一行在围栏前，输入写成新的代码行，围栏挪到下一行。
 * - 删除剪掉围栏那一段（连同它前面的换行）；从围栏行尾删起的，删完围栏后面仍得是换行或文末。
 * - 收尾行的容器前缀（引用的 `>`、列表缩进）照常可改：缩进、退出容器时整块一起挪，围栏仍独占一行。
 *   整块一起删的不拦。
 */
function protectedFrom(tail: FenceTail): number {
  return tail.empty ? tail.fenceStart - tail.prefix.length - 1 : tail.codeEnd
}

/** 第一个隐藏区间伸到 pos 或更后面的收尾围栏。 */
function firstTailFrom(tails: readonly FenceTail[], pos: number): number {
  let low = 0, high = tails.length
  while (low < high) {
    const mid = (low + high) >> 1
    if (tails[mid].atomEnd < pos) low = mid + 1
    else high = mid
  }
  return low
}

/** 改写后的一处修改。cursor 是光标在插入内容里的偏移。 */
interface Piece { from: number; to: number; insert: string; cursor: number }

/** 写进代码末尾；空代码块在围栏前写，内容成为新的代码行，围栏挪到下一行。 */
const atRest = (tail: FenceTail, insert: string, cursor: number): Piece => tail.empty
  ? { from: tail.fenceStart, to: tail.fenceStart, insert: insert + '\n' + tail.prefix, cursor }
  : { from: tail.codeEnd, to: tail.codeEnd, insert, cursor }

function guardChange(state: EditorState, tails: readonly FenceTail[], from: number, to: number, insert: string): Piece[] | null {
  let pieces: Piece[] = [{ from, to, insert, cursor: insert.length }]
  let touched = false
  const length = state.doc.length
  for (let i = firstTailFrom(tails, from); i < tails.length; i++) {
    const tail = tails[i]
    const guardFrom = protectedFrom(tail)
    if (guardFrom > to) break
    if (from <= tail.block && to >= tail.fenceEnd) continue
    const lineFrom = tail.fenceStart - tail.prefix.length
    const next: Piece[] = []
    for (const piece of pieces) {
      if (piece.from >= lineFrom && piece.to <= tail.fenceStart && /^[ \t>]*$/.test(piece.insert)
        && !(tail.empty && piece.from === tail.fenceStart && piece.insert)) { next.push(piece); continue }
      // 从围栏行尾删起：删完后面接的不是换行（会把下一段接到围栏上）时，留下围栏后的那个换行。
      const joins = (insert: string) => insert ? !insert.startsWith('\n') : piece.to < length && state.doc.sliceString(piece.to, piece.to + 1) !== '\n'
      const after = (insert: string, cursor: number): Piece => joins(insert)
        ? { from: tail.fenceEnd + 1, to: piece.to, insert, cursor } : { from: tail.fenceEnd, to: piece.to, insert, cursor }
      if (piece.from === piece.to) {
        // 纯插入：落在围栏里就挪到代码末尾。围栏后面另起一行的插入（文末新起一段）不碍事。
        const inside = piece.from > restOf(tail) && piece.from <= tail.fenceEnd
          && !(piece.from === tail.fenceEnd && piece.insert.startsWith('\n'))
        if (!piece.insert || !inside && !(tail.empty && piece.from === tail.fenceStart)) { next.push(piece); continue }
        touched = true
        next.push(atRest(tail, piece.insert, piece.cursor))
        continue
      }
      if (piece.to <= guardFrom || piece.from > tail.fenceEnd) { next.push(piece); continue }
      if (piece.from === tail.fenceEnd) {
        if (!joins(piece.insert)) { next.push(piece); continue }
        touched = true
        next.push(after(piece.insert, piece.cursor))
        continue
      }
      touched = true
      // 删除剪掉围栏那一段；替换进来的字放在剪剩的头一段，剪没了就放到代码末尾。
      if (piece.from < guardFrom) next.push({ from: piece.from, to: guardFrom, insert: piece.insert, cursor: piece.cursor })
      else if (piece.insert) next.push(atRest(tail, piece.insert, piece.cursor))
      if (piece.to > tail.fenceEnd) next.push(after('', 0))
    }
    pieces = next
  }
  return touched ? pieces : null
}

/** 行首（引用、列表标记之后）是三个以上的反引号或波浪线：这一行可能开始或结束一个代码块。 */
const FENCE_LINE = /^(?:[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])(?=[ \t])))*[ \t]*(?:`{3,}|~{3,})/m

/** 一份原文和它的语法树。文首属性区里的 YAML 不是 Markdown，里面解析出的代码块不算。 */
interface Shape { doc: Text; tree: Tree; skip: number }

function shapeOf(doc: Text, tree?: Tree): Shape {
  const front = doc.sliceString(0, 3) === '---'
  return {
    doc, tree: tree ?? markdownParser.parse(new DocInput(doc)),
    skip: front ? frontmatterRange(doc.toString())?.to ?? 0 : 0,
  }
}

/**
 * 编辑前的原文和语法树。编辑器在后台只解析到视口附近，长文档的树不完整；判断只要解析到编辑所在的块
 * 和它后面第一行，不够时再往后补（parsed 是已经确定解析到的位置）。
 */
interface Before extends Shape { state: EditorState; parsed: number }

function shapeBefore(state: EditorState, upto: number): Before {
  const before = { ...shapeOf(state.doc, markdownParser.parse('')), state, parsed: 0 }
  parseBefore(before, upto)
  return before
}

function parseBefore(before: Before, upto: number): void {
  upto = Math.min(upto, before.doc.length)
  const tree = ensureSyntaxTree(before.state, upto, 200)
  if (tree) { before.tree = tree; before.parsed = upto }
  else { before.tree = markdownParser.parse(new DocInput(before.doc)); before.parsed = before.doc.length }
}

/** 判断要看到的最远处：每处改动所在代码块的结尾之后，第一行没被改到的文字。 */
function reach(old: Shape, changes: ChangeSet): number {
  let need = 0
  changes.iterChangedRanges((fromA, toA) => {
    const end = Math.min(Math.max(toA, codeNode(old, fromA)?.to ?? toA), old.doc.length)
    let line = old.doc.lineAt(end)
    for (let n = line.number + 1; n <= old.doc.lines; n++) {
      line = old.doc.line(n)
      if (/\S/.test(line.text) && !rewrites(changes, line.from, line.to)) break
    }
    need = Math.max(need, line.to)
  })
  return need
}

/** 编辑前的树补到 reach 够得着的地方。块的结尾可能在已解析的范围之外，补完再看一次。 */
function prepare(old: Before, changes: ChangeSet): number {
  for (;;) {
    const need = reach(old, changes)
    if (need <= old.parsed) return need
    parseBefore(old, need)
  }
}

/** 编辑之后的语法树：和编辑器一样复用编辑前的树，只重新解析改动附近，解析到 upto 为止。 */
function shapeAfter(old: Before, changes: ChangeSet, doc: Text, upto: number): Shape {
  const ranges: ChangedRange[] = []
  changes.iterChangedRanges((fromA, toA, fromB, toB) => { ranges.push({ fromA, toA, fromB, toB }) })
  const fragments = TreeFragment.applyChanges(TreeFragment.addTree(old.tree, [], old.parsed < old.doc.length), ranges)
  const parse = markdownParser.startParse(new DocInput(doc), fragments)
  parse.stopAt(Math.min(upto, doc.length))
  let tree: Tree | null
  while (!(tree = parse.advance())) { /* 解析到 upto */ }
  return shapeOf(doc, tree)
}

/** 一行在代码块结构里的角色：正文、开头围栏、代码、收尾围栏。 */
function roleAt(shape: Shape, pos: number): string {
  const node = codeNode(shape, pos, [1])
  if (!node) return 'text'
  if (node.name !== 'FencedCode') return 'code'
  if (pos <= shape.doc.lineAt(node.from).to) return 'open'
  return closedFence(shape.doc, node) && pos >= shape.doc.lineAt(node.lastChild!.from).from ? 'close' : 'code'
}

/** pos 处的代码块（围栏代码或缩进代码）。 */
function codeNode(shape: Shape, pos: number, sides: readonly (-1 | 1)[] = [1, -1]): SyntaxNode | null {
  if (pos < shape.skip) return null
  for (const side of sides) {
    for (let node: SyntaxNode | null = shape.tree.resolveInner(pos, side); node; node = node.parent) {
      if (node.name === 'FencedCode' || node.name === 'CodeBlock') return node.from < shape.skip ? null : node
    }
  }
  return null
}

function closedFence(doc: Text, node: SyntaxNode): boolean {
  const last = node.lastChild
  return node.name === 'FencedCode' && !!last && last.name === 'CodeMark' && last.from > doc.lineAt(node.from).to
}

/** 编辑改到了 from–to 这段原文（删掉或改写了其中的字）。只是在它前后插入不算。 */
function rewrites(changes: ChangeDesc, from: number, to: number): boolean {
  let hit = false
  changes.iterChangedRanges((fromA, toA) => { hit ||= fromA < to && toA > from })
  return hit
}

/**
 * 这次编辑有没有把代码块的结构改坏：编辑碰到的闭合代码块不再闭合、不再由原来那条收尾围栏闭合
 * （那条围栏被这次编辑删掉的除外），或者编辑之后第一段文字「是不是代码」变了。
 * 用和编辑器同一个解析器解析前后两份原文来判断，不靠逐条猜哪些写法会闭合代码块。
 */
function breaksCode(old: Before, changes: ChangeSet, newDoc: Text): boolean {
  const next = shapeAfter(old, changes, newDoc, changes.mapPos(prepare(old, changes), 1))
  let broken = false
  changes.iterChangedRanges((fromA, toA, fromB) => {
    if (broken) return
    const before = codeNode(old, fromA)
    if (before && closedFence(old.doc, before)) {
      const after = codeNode(next, fromB)
      const close = before.lastChild!
      if (after && (!closedFence(newDoc, after)
        || !rewrites(changes, close.from, close.to) && after.lastChild!.from !== changes.mapPos(close.from, 1))) { broken = true; return }
    }
    const end = Math.min(Math.max(toA, before?.to ?? toA), old.doc.length)
    // 编辑之后第一行没被改到的文字，角色不能变：收尾围栏变成开头围栏，前后虽然都在代码里，后文却被卷进去了。
    for (let n = old.doc.lineAt(end).number + 1; n <= old.doc.lines; n++) {
      const line = old.doc.line(n)
      const lead = line.text.search(/\S/)
      if (lead < 0 || rewrites(changes, line.from, line.to)) continue
      const pos = line.from + lead
      broken = roleAt(old, pos) !== roleAt(next, changes.mapPos(pos, 1))
      break
    }
  })
  return broken
}

/**
 * 编辑可能改变代码块的结构：改动前后涉及的行里，有一行行首是围栏。
 * 行中间的反引号（行内代码里的示例）改变不了块结构，不必整篇解析。
 */
function mayReshape(oldDoc: Text, changes: ChangeSet, newDoc: Text): boolean {
  let found = false
  changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    found ||= FENCE_LINE.test(oldDoc.sliceString(oldDoc.lineAt(fromA).from, oldDoc.lineAt(toA).to))
      || FENCE_LINE.test(newDoc.sliceString(newDoc.lineAt(fromB).from, newDoc.lineAt(toB).to))
  })
  return found
}

/** 守卫改写后的事务：落进隐藏围栏的输入挪走，删除剪掉围栏。 */
function guardedSpec(tr: Transaction, changes: { from: number; to: number; text: string; pieces: Piece[] | null }[]): TransactionSpec {
  const pieces: Piece[] = changes.flatMap(change =>
    change.pieces ?? [{ from: change.from, to: change.to, insert: change.text, cursor: change.text.length }])
  const kept = pieces.filter(piece => piece.from < piece.to || piece.insert).sort((a, b) => a.from - b.from)
  const changeSet = ChangeSet.of(kept as ChangeSpec[], tr.startState.doc.length)
  // 光标跟着输入走，没有输入就停在删除处。编辑器只有一个选区。
  const typed = kept.filter(piece => piece.insert)
  const anchor = typed.length === 1 ? changeSet.mapPos(typed[0].from, -1) + typed[0].cursor
    : changeSet.mapPos(kept[0]?.from ?? tr.startState.selection.main.head, -1)
  const line = tr.startState.doc.lineAt(typed[0]?.from ?? 0)
  const effects = tr.isUserEvent('input.type.compose') && typed.length === 1 && typed[0].insert.length > typed[0].cursor
    ? [setComposedLine.of({ pos: changeSet.mapPos(typed[0].from, -1), prefix: tr.startState.sliceDoc(line.from, typed[0].from) })] : []
  return {
    changes: changeSet, selection: EditorSelection.single(anchor),
    effects: [...tr.effects, ...effects],
    userEvent: tr.annotation(Transaction.userEvent),
    scrollIntoView: tr.scrollIntoView,
  }
}

/**
 * 编辑把代码块的围栏配对打乱了（代码里拼出了一行能闭合它的围栏、删到了另一块里），把编辑落进的那个代码块
 * 配回编辑之后第一条原有的收尾围栏：收尾围栏看不见，用户也没打算在这里结束代码块。两条围栏用同一种符号，
 * 长度超过代码里最长的同种符号，代码里的那些行留作代码。
 */
function repairFences(state: EditorState, old: Shape, edit: ChangeSet, newDoc: Text): ChangeSet | null {
  const changes: ChangeSpec[] = []
  const seen = new Set<number>()
  const used = new Set<number>()
  edit.iterChangedRanges((fromA, toA) => {
    const block = codeNode(old, fromA)
    if (!block || seen.has(block.from) || !closedFence(old.doc, block) || fromA <= old.doc.lineAt(block.from).to) return
    // 编辑之后第一条没被这次编辑改到的原有收尾围栏。
    let close: SyntaxNode | null = null
    old.tree.iterate({
      from: toA, to: old.doc.length,
      enter: ref => {
        if (close) return false
        if (ref.name !== 'FencedCode' || ref.from < old.skip) return
        const node = ref.node, mark = node.lastChild!
        if (closedFence(old.doc, node) && mark.from >= toA && !rewrites(edit, mark.from, mark.to)) close = mark
        return false
      },
    })
    if (!close) return
    const end: SyntaxNode = close
    seen.add(block.from)
    used.add(end.from)
    const open = block.firstChild!
    const char = old.doc.sliceString(open.from, open.from + 1)
    const body = newDoc.sliceString(edit.mapPos(old.doc.lineAt(block.from).to, -1), edit.mapPos(end.from, 1))
    let length = open.to - open.from
    for (const run of body.match(char === '`' ? /`+/g : /~+/g) ?? []) length = Math.max(length, run.length + 1)
    if (length > open.to - open.from) changes.push({ from: edit.mapPos(open.from, -1), to: edit.mapPos(open.to, -1), insert: char.repeat(length) })
    const mark = old.doc.sliceString(end.from, end.to)
    if (end.from > block.to) {
      // 配到了后面另一块的收尾围栏：那一行换成本块的容器前缀，围栏才和本块在同一个引用、列表里。
      const openLine = old.doc.lineAt(block.from)
      const prefix = continuationPrefix(state, old.tree, openLine.from, open.from)
      const line = old.doc.lineAt(end.from)
      changes.push({ from: edit.mapPos(line.from, 1), to: edit.mapPos(end.to, 1), insert: prefix + char.repeat(length) })
    } else if (mark[0] !== char || mark.length < length) {
      changes.push({ from: edit.mapPos(end.from, 1), to: edit.mapPos(end.to, 1), insert: char.repeat(length) })
    }
  })
  // 开头围栏被这次编辑删掉的代码块，剩下的收尾围栏没有了开头，会变成新的开头把后文卷进代码：一起删掉。
  edit.iterChangedRanges((fromA, toA) => {
    old.tree.iterate({
      from: fromA, to: toA,
      enter: ref => {
        if (ref.name !== 'FencedCode' || ref.from < old.skip) return
        const node = ref.node, open = node.firstChild!, mark = node.lastChild!
        if (!closedFence(old.doc, node) || used.has(mark.from) || !rewrites(edit, open.from, open.to) || rewrites(edit, mark.from, mark.to)) return false
        used.add(mark.from)
        const line = old.doc.lineAt(mark.from)
        changes.push({ from: edit.mapPos(Math.max(0, line.from - 1), 1), to: edit.mapPos(line.to, 1), insert: '' })
        return false
      },
    })
  })
  return changes.length ? ChangeSet.of(changes, newDoc.length) : null
}

/**
 * 代码块的结构由事务这一层统一保护：
 * - 落进看不见的收尾围栏的输入一定挪进代码里，光标不能留在看不见的地方；
 * - 其余编辑照原样执行，除非把代码块的结构改坏了：这时依次试守卫改写（删除剪掉围栏），
 *   以及把编辑落进的代码块配回原有的收尾围栏，用第一个不坏结构的结果。
 */
const protectCodeBlocks = EditorState.transactionFilter.of(tr => {
  if (!tr.docChanged || !(tr.isUserEvent('input') || tr.isUserEvent('delete') || tr.isUserEvent('move'))) return tr
  // 查找替换按源码里的匹配坐标改，不是在光标处打字，原样执行。
  if (tr.isUserEvent('input.replace') || tr.isUserEvent('input.complete')) return tr
  const tails = hiddenFenceTails(tr.startState)
  const changes: { from: number; to: number; text: string; pieces: Piece[] | null }[] = []
  let touched = false, moved = false
  tr.changes.iterChanges((from, to, _fromB, _toB, inserted) => {
    const text = inserted.toString()
    const pieces = tails.length ? guardChange(tr.startState, tails, from, to, text) : null
    if (pieces) touched = true
    if (pieces && from === to && text) moved = true
    changes.push({ from, to, text, pieces })
  })
  if (!touched && !mayReshape(tr.startState.doc, tr.changes, tr.state.doc)) return tr
  // 整行上下挪动会把看不见的围栏一起搬走，跨不过去就不挪。
  if (touched && tr.isUserEvent('move.line')) return {}
  const start = tr.startState
  const guarded = touched ? guardedSpec(tr, changes) : null
  const candidates: { spec: Transaction | TransactionSpec; changes: ChangeSet; doc: Text }[] = []
  if (!moved) candidates.push({ spec: tr, changes: tr.changes, doc: tr.state.doc })
  if (guarded) {
    const edit = guarded.changes as ChangeSet
    candidates.push({ spec: guarded, changes: edit, doc: edit.apply(start.doc) })
  }
  const fallback = candidates[candidates.length - 1]
  if (moved && !mayReshape(start.doc, fallback.changes, fallback.doc)) return fallback.spec
  let first = 0
  for (const candidate of candidates) candidate.changes.iterChangedRanges((_fromA, toA) => { first = Math.max(first, start.doc.lineAt(toA).to) })
  const old = shapeBefore(start, first)
  for (const candidate of candidates) if (!breaksCode(old, candidate.changes, candidate.doc)) return candidate.spec
  for (const candidate of candidates) {
    const repair = repairFences(start, old, candidate.changes, candidate.doc)
    if (repair && !breaksCode(old, candidate.changes.compose(repair), repair.apply(candidate.doc))) {
      return [candidate.spec, { changes: repair, sequential: true }]
    }
  }
  return fallback.spec
})

// 空代码块里开始组字时，拼音写成新的代码行，围栏挪到下一行；取消组字时拼音被删光，
// 新起的那一行也要撤掉，不然取消一次就平白多出一个空行。只认组字期间由这里新起的那一行，
// 而且那一行要和新起时一样只剩原来的容器前缀：提交的 `>`、空格是用户的字，不能当成取消。
interface ComposedLine { pos: number; prefix: string }
const setComposedLine = StateEffect.define<ComposedLine | null>()
const composedLine = StateField.define<ComposedLine | null>({
  create: () => null,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setComposedLine)) return effect.value
    if (value === null || !tr.docChanged && !tr.selection) return value
    return tr.isUserEvent('input.type.compose') || tr.isUserEvent('delete') || !tr.docChanged
      ? { pos: tr.changes.mapPos(value.pos, -1), prefix: value.prefix } : null
  },
})

const cancelComposition = EditorState.transactionFilter.of(tr => {
  const composed = tr.startState.field(composedLine, false)
  if (!composed || !tr.docChanged) return tr
  const { state } = tr
  const line = state.doc.lineAt(tr.changes.mapPos(composed.pos, -1))
  if (line.number === 1 || line.text !== composed.prefix) return tr
  const fence = fencedCodeAt(state, line.from)
  const tail = fence && closingFence(state, fence)
  if (!fence || !tail || state.doc.lineAt(fence.from).number !== line.number - 1
    || state.doc.lineAt(tail.fenceStart).number !== line.number + 1) return tr
  return [tr, {
    changes: { from: line.from - 1, to: line.to },
    selection: { anchor: tail.fenceStart - line.length - 1 },
    effects: setComposedLine.of(null),
    sequential: true,
  }]
})

/** 选区跨过看不见的收尾围栏（一头在代码里，一头在外面）。 */
function crossesHiddenFence(state: EditorState, from: number, to: number): boolean {
  const tails = hiddenFenceTails(state)
  for (let i = firstTailFrom(tails, from); i < tails.length; i++) {
    const tail = tails[i]
    if (protectedFrom(tail) >= to) break
    if (from <= tail.block && to >= tail.fenceEnd) continue
    if (from < tail.fenceEnd) return true
  }
  return false
}

// 跨过看不见的收尾围栏的选区不能拖：拖走、复制过去的文字里会夹着这条围栏，落到哪里都会多出一条围栏。
const noDragAcrossFence = EditorView.domEventHandlers({
  dragstart(event, view) {
    const { from, to } = view.state.selection.main
    if (from === to || !crossesHiddenFence(view.state, from, to)) return false
    event.preventDefault()
    return true
  },
})

// 只检查这次编辑涉及的围栏。旧文件里本来就没闭合的块保持原样。
// 在隐藏行守卫之后、选区修正之前执行，补写和用户编辑共用一笔历史。
const pairFences = EditorState.transactionFilter.of(tr => {
  const { startState: start, changes, newDoc: doc } = tr
  if (!tr.docChanged || !mayReshape(start.doc, changes, doc)) return tr
  const old = shapeBefore(start, start.doc.length)
  // 同一笔替换可在多行生成开头。前一条没闭合时，解析器会把后面的开头当作代码。
  // 每次只往后处理新露出的部分，所有修正仍合成一个 ChangeSet。
  let last = -1
  changes.iterChangedRanges((_a, _b, _c, to) => { last = to })
  let after = -1
  for (;;) {
    const { repairs, resume } = fenceRepairs(old, tr, after)
    if (!repairs.length) return tr
    const patch = ChangeSet.of(repairs, tr.newDoc.length)
    const spec = { changes: patch, sequential: true, filter: false }
    if (resume <= after || resume >= last) return [tr, spec]
    tr = start.update(tr, spec)
    after = patch.mapPos(resume, 1)
    last = patch.mapPos(last, 1)
  }
})

function fenceRepairs(old: Before, tr: Transaction, after: number) {
  const { startState: start, changes, newDoc: doc } = tr
  const next = shapeBefore(tr.state, doc.length)
  let resume = -1
  const inverse = changes.invertedDesc
  const repairs: ChangeSpec[] = []
  const seen = new Set<number>()
  let math: ReturnType<typeof scanMath> | undefined

  // 开头被改坏时，空块的收尾行也一起撤掉。不能只看有没有删到标记，
  // 在标记前插入正文同样会使它失效。
  if (after < 0) changes.iterChangedRanges((from, to) => {
    const line = start.doc.lineAt(from)
    old.tree.iterate({ from: line.from, to: start.doc.lineAt(to).to, enter(ref) {
      if (ref.name !== 'FencedCode' || ref.from < old.skip) return
      const tail = closingFence(start, ref.node)
      if (from > start.doc.lineAt(ref.from).to || !tail?.empty || seen.has(ref.from) || rewrites(changes, tail.fenceStart, tail.fenceEnd)) return false
      const end = changes.mapPos(tail.fenceStart, 1)
      const block = codeNode(next, end, [1])
      if (block && block.from < end && closedFence(doc, block) && block.lastChild!.from === end) return false
      const open = codeNode(next, changes.mapPos(ref.from, 1), [1])
      if (open?.name === 'FencedCode' && open.from < end && doc.lineAt(open.from).number === doc.lineAt(end).number - 1) return false
      const close = doc.lineAt(end)
      if (close.number > 1 && close.from > changes.mapPos(ref.from, -1) && close.text === start.doc.lineAt(tail.fenceStart).text) {
        repairs.push({ from: close.from - 1, to: close.to })
        seen.add(ref.from)
      }
      return false
    } })
  })

  const checked = new Set<number>()
  changes.iterChangedRanges((_from, _to, from, to) => {
    next.tree.iterate({ from: doc.lineAt(from).from, to: doc.lineAt(to).to, enter(ref) {
      if (ref.name !== 'FencedCode' || ref.from < next.skip || ref.from <= after || checked.has(ref.from)) return
      checked.add(ref.from)
      const block = ref.node, mark = block.firstChild!
      const line = doc.lineAt(mark.from)
      const pos = inverse.mapPos(mark.from, 1)
      const before = codeNode(old, pos, [1])
      const same = before?.name === 'FencedCode' && before.from === pos
        && !rewrites(inverse, mark.from, mark.from + 1)
      if (same && !closedFence(old.doc, before)) return false
      if (closedFence(doc, block)) {
        // 闭合标记是新写的，或原本独立的开头，允许配对。不能借用下方完整块的任一端。
        const end = block.lastChild!
        if (rewrites(inverse, end.from, end.to)) return false
        const at = inverse.mapPos(end.from, 1)
        const owner = codeNode(old, at, [1])
        if (!owner || !closedFence(old.doc, owner) || same && owner.from === pos
          || owner.from !== at && owner.lastChild!.from !== at
          || rewrites(changes, owner.from, owner.firstChild!.to)) return false
      }
      const chars = doc.sliceString(mark.from, mark.to)
      if (same) {
        // 加长开头保留原配对，代码内容不动。
        const end = before.lastChild!
        if (!rewrites(changes, end.from, end.to) && chars.length > end.to - end.from) {
          repairs.push({ from: changes.mapPos(end.from, 1), to: changes.mapPos(end.to, -1), insert: chars })
          return false
        }
      } else {
        if (!math) {
          const text = old.doc.toString()
          math = /[$\\]/.test(text) ? scanMath(text, excludedRanges(text, old.tree)) : []
        }
        if (math.some(m => m.block && m.from < pos && pos < m.to)) return false
      }
      resume = line.to
      const prefix = continuationPrefix(tr.state, next.tree, line.from, mark.from)
      repairs.push({ from: line.to, insert: '\n' + prefix + chars })
      return false
    } })
  })
  return { repairs, resume }
}

// 历史重做跳过事务过滤器，默认把光标映射到整段插入的末尾（收尾围栏后）。
// 只校正重做新空块的落点，沿用原事务的历史标记，不另发一次选区变化。
export function restoreFenceCursor(tr: Transaction): Transaction {
  const cursor = tr.newSelection.main
  if (!tr.isUserEvent('redo') || !cursor.empty) return tr
  const tail = fenceAround(tr.state, cursor.head)
  if (!tail?.empty || tail.fenceEnd !== cursor.head || !rewrites(tr.changes.invertedDesc, tail.fenceStart, tail.fenceEnd)) return tr
  return tr.startState.update(tr, {
    sequential: true, filter: false, selection: { anchor: tr.newDoc.lineAt(tail.block).to },
  })
}

// 回车写入真正的空代码行，单独撤销即可回到开头行。旧文件未闭合时也允许显式确认。
function closeFenceOnEnter(view: EditorView): boolean {
  if (view.composing || !editable(view)) return false
  const state = view.state
  const { main, ranges } = state.selection
  const line = state.doc.lineAt(main.head)
  if (ranges.length !== 1 || !main.empty || main.head !== line.to || !FENCE_LINE.test(line.text)) return false
  const shape = shapeBefore(state, state.doc.length)
  const fence = codeNode(shape, main.head, [-1])
  if (fence?.name !== 'FencedCode' || fence.from < line.from) return false
  const tail = closingFence(state, fence)
  if (tail && !tail.empty) return false
  const newline = '\n' + continuationPrefix(state, shape.tree, line.from, fence.from)
  view.dispatch({
    changes: { from: line.to, insert: tail ? newline : newline + newline + state.sliceDoc(fence.from, fence.firstChild!.to) },
    selection: { anchor: line.to + newline.length },
    userEvent: 'input', scrollIntoView: true,
  })
  return true
}

// 点最后一行代码右侧时，坐标落在收起的收尾行上；原子区间会把它推到较近的一端，可能推到下一段。
// 单击落在这里时起点直接定在代码末尾，拖动时从这里起选。
const fenceTailClick = EditorView.mouseSelectionStyle.of((view, event) => {
  if (event.button !== 0 || event.detail !== 1 || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return null
  const start = view.posAndSideAtCoords({ x: event.clientX, y: event.clientY }, false)
  const tail = hiddenFenceTailAt(view.state, start.pos)
  if (!tail || !insideTail(tail, start.pos)) return null
  let anchor = restOf(tail)
  return {
    update(update) { if (update.docChanged) anchor = update.changes.mapPos(anchor, -1) },
    get(current) {
      const { pos } = view.posAndSideAtCoords({ x: current.clientX, y: current.clientY }, false)
      const now = hiddenFenceTailAt(view.state, pos)
      return EditorSelection.create([pos === anchor || (now && insideTail(now, pos) && restOf(now) === anchor)
        ? EditorSelection.cursor(anchor, -1)
        : EditorSelection.range(anchor, pos)])
    },
  }
})

export const codeFence: Extension = [
  fenceTailClick,
  // 后执行的过滤器拿到最终落点。段落排版会把落进块间分隔的光标推回分隔起点，那正是收尾围栏的行尾，
  // 所以这里要排在它之后（过滤器按优先级从低到高执行）。
  Prec.high(fenceSelection),
  noDragAcrossFence,
  protectCodeBlocks,
  Prec.high(pairFences),
  composedLine,
  cancelComposition,
  Prec.highest(keymap.of([
    { key: 'Enter', run: closeFenceOnEnter },
    { key: 'Delete', run: deleteForward },
    { mac: 'Ctrl-d', run: deleteForward },
    { mac: 'Alt-Delete', win: 'Ctrl-Delete', linux: 'Ctrl-Delete', run: deleteForward },
    { mac: 'Mod-Delete', run: deleteForward },
    { key: 'Backspace', run: deleteBackward },
    { mac: 'Alt-Backspace', win: 'Ctrl-Backspace', linux: 'Ctrl-Backspace', run: deleteBackward },
    { mac: 'Mod-Backspace', run: deleteBackward },
  ])),
]
