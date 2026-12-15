// Block edges on a phone: code fences, quotes and headings.
//
// The rendered view hides Markdown markers (live-preview.ts): a code block's
// ``` fences become an empty first and last line wearing the block's background,
// a quote's `> ` and a heading's `# ` disappear. With a mouse that is fine, the
// pointer lands on text. With a finger and a native caret it is not:
//
//   · a tap under a code block that ends the document lands on the hidden
//     closing fence; the caret draws "below the block", but what is typed there
//     becomes ```abc, the fence stops closing, and everything after is swallowed
//     into the block (2026-12-15 真机反馈：视觉在块外，实际写在块内);
//   · backspace at the start of the first code line glues it to the opening fence
//     and the code turns into the block's language label;
//   · a caret before a hidden `> ` or `# ` types in front of the marker and the
//     line stops being a quote or a heading.
//
// So, iOS only (desktop behaviour stays as it is):
//   1. A caret never rests on a fence line or before a hidden quote/heading marker:
//      it is moved to where the user meant (after the block, into the code, after
//      the marker). Under a block that ends the document a paragraph line is made.
//   2. Enter on the empty last line of a code block that has code leaves the block
//      (Bear / Notion style); Enter elsewhere in the code is an ordinary newline.
//   3. Backspace never merges a code line into a fence.
//   4. The block shows its edges: a small 「代码块」 (or language) label on top and
//      a hairline frame, so inside and outside are never ambiguous.
//   5. Enter against a span's closing mark (`~~文字|~~`, or the word a format key
//      just wrapped and left selected) breaks after the marks, never between them.
//
// Enter reaches the page three ways on iOS, and every one goes through the same
// rules: the hardware / English keyboard sends keydown 13 (CodeMirror holds it and
// replays it into the keymap); the Chinese keyboard's 换行 often sends keydown 229
// and only a beforeinput insertParagraph, which never reaches the keymap; and
// whatever slips past both arrives as a DOM change that inserts "\n". So: a
// highest-precedence keymap, a beforeinput handler that replays the key into that
// keymap, and a transaction filter that rewrites a bare "\n" insertion.

import { syntaxTree } from '@codemirror/language'
import type { SyntaxNode } from '@lezer/common'
import {
  Annotation, EditorSelection, EditorState, Prec, Transaction, type Extension, type Line, type TransactionSpec,
} from '@codemirror/state'
import {
  Decoration, EditorView, ViewPlugin, WidgetType, keymap, type DecorationSet, type ViewUpdate,
} from '@codemirror/view'
import { inlineEnterPoint } from './mobile-commands'

export interface Fence {
  from: number
  to: number
  open: Line
  /** null when the fence never closes (it then runs to the end of the document). */
  close: Line | null
  /** End of the ``` marker on the opening line. */
  markEnd: number
  info: string
}

/** The fenced code block that contains `pos`, if any. */
export function fenceAt(state: EditorState, pos: number): Fence | null {
  let found: Fence | null = null
  syntaxTree(state).iterate({
    from: pos,
    to: pos,
    enter(node) {
      if (found) return false
      if (node.name !== 'FencedCode') return
      if (pos < node.from || pos > node.to) return false
      const open = state.doc.lineAt(node.from)
      const last = node.node.lastChild
      const closed = Boolean(last && last.name === 'CodeMark' && last.from > open.to)
      const mark = node.node.firstChild
      const info = node.node.getChild('CodeInfo')
      found = {
        from: node.from,
        to: node.to,
        open,
        close: closed && last ? state.doc.lineAt(last.from) : null,
        markEnd: mark?.name === 'CodeMark' ? mark.to : open.from,
        info: info ? state.doc.sliceString(info.from, info.to) : '',
      }
      return false
    },
  })
  return found
}

function contentLines(state: EditorState, fence: Fence): { first: number; last: number } | null {
  const first = fence.open.number + 1
  const last = fence.close ? fence.close.number - 1 : state.doc.lines
  return first <= last ? { first, last } : null
}

function fenceHasCode(state: EditorState, fence: Fence): boolean {
  const lines = contentLines(state, fence)
  if (!lines) return false
  for (let n = lines.first; n <= lines.last; n++) if (state.doc.line(n).text.trim()) return true
  return false
}

/**
 * Leave the code block: caret on a paragraph line right after the closing fence,
 * made if it is missing. With `dropBlankLast`, the empty last code line the caret
 * sits on is removed first (it was only there because Enter made it).
 */
export function exitFenceSpec(state: EditorState, fence: Fence, dropBlankLast: boolean): TransactionSpec | null {
  if (!fence.close) return closeFenceSpec(state, fence)
  const close = fence.close
  const changes: Array<{ from: number; to: number; insert: string }> = []
  const lines = contentLines(state, fence)
  let removed = 0
  if (dropBlankLast && lines && lines.last > lines.first) {
    const blank = state.doc.line(lines.last)
    if (!blank.text.trim()) {
      changes.push({ from: blank.from - 1, to: blank.to, insert: '' })
      removed = blank.to - (blank.from - 1)
    }
  }
  const below = afterFence(state, close)
  let caret: number
  if (below.caret !== null) {
    caret = below.caret - removed
  } else {
    changes.push({ from: below.insertAt, to: below.insertAt, insert: '\n' })
    caret = below.insertAt - removed + 1
  }
  return {
    changes,
    selection: EditorSelection.cursor(caret),
    scrollIntoView: true,
    userEvent: 'input',
    annotations: iosEnter.of(true),
  }
}

/**
 * A block that never closes runs to the end of the document: leaving it means
 * writing its closing fence. An empty last line becomes the fence; otherwise the
 * fence goes on a line of its own. The caret lands on a fresh line under it.
 */
function closeFenceSpec(state: EditorState, fence: Fence): TransactionSpec | null {
  const marker = /(`{3,}|~{3,})/.exec(state.doc.sliceString(fence.open.from, fence.markEnd))?.[1]
  if (!marker) return null
  const last = state.doc.line(state.doc.lines)
  if (last.number === fence.open.number) return null
  const blank = !last.text.trim() && last.number > fence.open.number + 1
  const from = blank ? last.from - 1 : last.to
  const insert = '\n' + marker + '\n'
  return {
    changes: { from, to: last.to, insert },
    selection: EditorSelection.cursor(from + insert.length),
    scrollIntoView: true,
    userEvent: 'input',
    annotations: iosEnter.of(true),
  }
}

/**
 * Where "under the block" is. Blank lines between blocks are only spacing in the
 * rendered view (paragraph-layout.ts hides them and moves a caret off them), so
 * it is the start of the next line that has text. With nothing but blank lines
 * below, a trailing blank line is a real place to type (the document's end);
 * with no line at all, one has to be made.
 */
function afterFence(state: EditorState, close: Line): { caret: number | null; insertAt: number } {
  for (let n = close.number + 1; n <= state.doc.lines; n++) {
    const line = state.doc.line(n)
    if (line.text.trim()) return { caret: line.from, insertAt: close.to }
  }
  if (close.number < state.doc.lines) return { caret: state.doc.line(state.doc.lines).from, insertAt: close.to }
  return { caret: null, insertAt: close.to }
}

// --- 1. caret placement ---

const QUOTE_PREFIX = /^[ \t]{0,3}(?:>[ \t]?)+/
const HEADING_PREFIX = /^#{1,6}[ \t]+/
/** Optional quote, indent, bullet or number, optional task box: all drawn, none typed into. */
const LIST_PREFIX = /^((?:[ \t]{0,3}>[ \t]?)*[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]?)?)/

function inside(state: EditorState, pos: number, names: string[]): boolean {
  for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, 1); node; node = node.parent) {
    if (names.includes(node.name)) return true
  }
  return false
}

type Placement = { caret: number; insert?: { at: number; text: string } }

/** Where an empty caret at `pos` should really be, or null if it is fine there. */
function placementFor(state: EditorState, pos: number): Placement | null {
  const line = state.doc.lineAt(pos)
  const fence = fenceAt(state, pos)
  if (fence) {
    if (fence.close && line.number === fence.close.number) {
      // On the hidden closing fence: the user meant "under the block".
      const below = afterFence(state, line)
      if (below.caret !== null) return { caret: below.caret }
      return { caret: below.insertAt + 1, insert: { at: below.insertAt, text: '\n' } }
    }
    if (line.number === fence.open.number) {
      // On the hidden opening fence: into the code.
      if (fence.open.number < state.doc.lines && (!fence.close || fence.close.number > fence.open.number + 1)) {
        return { caret: state.doc.line(fence.open.number + 1).from }
      }
      return { caret: fence.open.to + 1, insert: { at: fence.open.to, text: '\n' } }
    }
    return null
  }
  const list = LIST_PREFIX.exec(line.text)
  if (list && pos < line.from + list[1].length && inside(state, line.from + list[1].length - 1, ['ListItem'])) {
    return { caret: line.from + list[1].length }
  }
  const quote = QUOTE_PREFIX.exec(line.text)
  if (quote && pos < line.from + quote[0].length && inside(state, line.from + quote[0].length - 1, ['Blockquote'])) {
    return { caret: line.from + quote[0].length }
  }
  const heading = HEADING_PREFIX.exec(line.text)
  if (heading && pos < line.from + heading[0].length && inside(state, line.from, ['ATXHeading1', 'ATXHeading2', 'ATXHeading3', 'ATXHeading4', 'ATXHeading5', 'ATXHeading6'])) {
    return { caret: line.from + heading[0].length }
  }
  return null
}

/** The page's own corrections carry this, so the filter never corrects itself. */
const placed = Transaction.userEvent.of('select.ios-placed')

const caretPlacement = EditorState.transactionFilter.of((tr) => {
  if (tr.docChanged || !tr.selection) return tr
  if (!(tr.isUserEvent('select') && !tr.isUserEvent('select.ios-placed'))) return tr
  const range = tr.newSelection.main
  if (tr.newSelection.ranges.length !== 1 || !range.empty) return tr
  const fix = placementFor(tr.state, range.head)
  if (!fix) return tr
  const spec: TransactionSpec = {
    selection: EditorSelection.cursor(fix.caret),
    annotations: [placed, Transaction.addToHistory.of(false)],
    sequential: true,
  }
  if (fix.insert) spec.changes = { from: fix.insert.at, insert: fix.insert.text }
  return [tr, spec]
})

// --- 2 & 3. keys and typing at the edges ---

/** Marks the page's own Enter edits, so the newline filter never rewrites them. */
const iosEnter = Annotation.define<boolean>()

/** Enter in or at the edges of a code block, as one complete edit; null = ordinary Enter. */
export function fenceEnterSpec(state: EditorState): TransactionSpec | null {
  const range = state.selection.main
  if (state.selection.ranges.length > 1 || !range.empty) return null
  const fence = fenceAt(state, range.head)
  if (!fence) return null
  const line = state.doc.lineAt(range.head)
  const own = { scrollIntoView: true, userEvent: 'input', annotations: iosEnter.of(true) }
  if (fence.close && line.number === fence.close.number) {
    return { changes: { from: line.to, insert: '\n' }, selection: EditorSelection.cursor(line.to + 1), ...own }
  }
  if (line.number === fence.open.number) {
    const at = fence.open.to + 1
    return { changes: { from: fence.open.to, insert: '\n' }, selection: EditorSelection.cursor(at), ...own }
  }
  const lines = contentLines(state, fence)
  if (lines && line.number === lines.last && lines.last > lines.first && !line.text.trim() && fenceHasCode(state, fence)) {
    return exitFenceSpec(state, fence, true)
  }
  return null
}

/** Where Enter should break when the caret or selection touches a span's closing mark. */
function inlineEnterAt(state: EditorState): { at: number; drop?: [number, number] } | null {
  const range = state.selection.main
  if (state.selection.ranges.length > 1) return null
  const line = state.doc.lineAt(range.from)
  if (range.to > line.to || fenceAt(state, range.from)) return null
  // Only the line is needed: offsets are shifted back to document positions.
  const point = inlineEnterPoint(line.text, range.from - line.from, range.to - line.from)
  if (!point) return null
  return {
    at: point.at + line.from,
    drop: point.drop ? [point.drop[0] + line.from, point.drop[1] + line.from] : undefined,
  }
}

/**
 * The keymap's Enter. A code-block edge is handled whole. A closing span mark
 * only moves the caret past the marks (or drops an empty pair) and then lets the
 * ordinary Enter run, so list items and quotes still continue on the next line.
 */
function enterKey(view: EditorView): boolean {
  const spec = fenceEnterSpec(view.state)
  if (spec) { view.dispatch(spec); return true }
  const inline = inlineEnterAt(view.state)
  if (inline) {
    if (inline.drop) {
      view.dispatch({ changes: { from: inline.drop[0], to: inline.drop[1], insert: '' }, selection: EditorSelection.cursor(inline.drop[0]), userEvent: 'delete', annotations: iosEnter.of(true) })
    } else {
      view.dispatch({ selection: EditorSelection.cursor(inline.at), annotations: [placed, iosEnter.of(true)] })
    }
  }
  return false
}

/** Replay Enter into the keymap the way CodeMirror itself does for iOS (dispatchKey). */
function replayEnter(view: EditorView): boolean {
  const down = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, cancelable: true } as KeyboardEventInit)
  ;(down as KeyboardEvent & { synthetic?: boolean }).synthetic = true
  view.contentDOM.dispatchEvent(down)
  return down.defaultPrevented
}

/**
 * When the last real keydown Enter (keyCode 13) arrived: CodeMirror owns that path.
 * Watched in the capture phase on the document, because CodeMirror's own iOS
 * keydown handling claims the event before any extension handler sees it.
 */
let enterKeyDownAt = 0
let enterWatch = false
function watchEnterKeys(): void {
  if (enterWatch || typeof document === 'undefined') return
  enterWatch = true
  document.addEventListener('keydown', (event) => {
    if (event.keyCode === 13 && !(event as KeyboardEvent & { synthetic?: boolean }).synthetic && !event.isComposing) {
      enterKeyDownAt = Date.now()
    } else {
      enterKeyDownAt = 0
    }
  }, true)
}

const enterEvents = EditorView.domEventHandlers({
  beforeinput(event, view) {
    if (event.inputType !== 'insertParagraph' && event.inputType !== 'insertLineBreak') return false
    // Only the event's own flag: CodeMirror's composing state can lag a moment
    // behind compositionend, and the 换行 right after a pinyin word is not composing.
    if (event.isComposing) return false
    // keydown 13 just came: CodeMirror replays it into the keymap after the DOM
    // change (its iOS pending-key path). Taking it here too would run Enter twice.
    // One keydown answers for one beforeinput only.
    const fromKey = Date.now() - enterKeyDownAt < 300
    enterKeyDownAt = 0
    if (fromKey) return false
    event.preventDefault()
    if (!replayEnter(view)) {
      view.dispatch(view.state.replaceSelection('\n'), { scrollIntoView: true, userEvent: 'input', annotations: iosEnter.of(true) })
    }
    return true
  },
})

/**
 * Last line of defence: a newline that reached the document as a plain DOM change
 * (no key event the keymap saw) gets the same rules as the Enter key.
 */
const enterGuard = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged || tr.annotation(iosEnter)) return tr
  const event = tr.annotation(Transaction.userEvent)
  if (!(event === 'input' || event?.startsWith('input.type'))) return tr
  const start = tr.startState
  const range = start.selection.main
  if (start.selection.ranges.length > 1) return tr
  let single: { fromA: number; toA: number; inserted: string } | null = null
  let count = 0
  tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    count++
    single = { fromA, toA, inserted: inserted.toString() }
  })
  if (count !== 1 || !single) return tr
  const { fromA, toA, inserted } = single as { fromA: number; toA: number; inserted: string }
  if (!/^\n[ \t]*$/.test(inserted) || fromA !== range.from || toA !== range.to) return tr
  const spec = fenceEnterSpec(start)
  if (spec) return spec
  const inline = inlineEnterAt(start)
  if (!inline) return tr
  if (inline.drop) {
    return { changes: { from: inline.drop[0], to: inline.drop[1], insert: '\n' }, selection: EditorSelection.cursor(inline.drop[0] + 1), scrollIntoView: true, userEvent: 'input', annotations: iosEnter.of(true) }
  }
  return { changes: { from: inline.at, insert: '\n' }, selection: EditorSelection.cursor(inline.at + 1), scrollIntoView: true, userEvent: 'input', annotations: iosEnter.of(true) }
})

/**
 * Backspace that would merge across a fence. Before the first code line: the
 * fence would swallow the code as its language, so nothing happens (an empty
 * block is removed instead). After the closing fence: the caret steps back into
 * the code instead of breaking the fence.
 */
function backspaceAtFence(view: EditorView): boolean {
  const { state } = view
  const range = state.selection.main
  if (state.selection.ranges.length > 1 || !range.empty) return false
  const line = state.doc.lineAt(range.head)
  if (range.head !== line.from || line.number === 1) return false
  const fence = fenceAt(state, range.head)
  if (fence && line.number === fence.open.number + 1) {
    if (!fenceHasCode(state, fence) && fence.close) {
      // An empty block: backspace removes it and leaves an empty paragraph.
      view.dispatch({
        changes: { from: fence.open.from, to: fence.close.to, insert: '' },
        selection: EditorSelection.cursor(fence.open.from),
        scrollIntoView: true,
        userEvent: 'delete.backward',
      })
    }
    return true
  }
  const prev = state.doc.line(line.number - 1)
  const above = fenceAt(state, prev.from)
  if (above && above.close && above.close.number === prev.number) {
    const lines = contentLines(state, above)
    const target = lines ? state.doc.line(lines.last).to : above.open.to
    if (!line.text.trim()) {
      // An empty paragraph under the block: remove it and step into the code.
      view.dispatch({ changes: { from: prev.to, to: line.to, insert: '' }, selection: EditorSelection.cursor(target), scrollIntoView: true, userEvent: 'delete.backward' })
    } else {
      view.dispatch({ selection: EditorSelection.cursor(target), scrollIntoView: true, annotations: placed })
    }
    return true
  }
  return false
}

/**
 * The same two rules for edits that never pass through the keymap (the iOS
 * software keyboard can deliver Backspace as a DOM change), plus typing that
 * somehow still lands on a fence line: it is moved off the fence.
 */
const fenceGuard = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged || tr.isUserEvent('input.type.compose')) return tr
  const typing = tr.isUserEvent('input.type') || tr.isUserEvent('input.paste')
  const deleting = tr.isUserEvent('delete.backward')
  if (!typing && !deleting) return tr
  const start = tr.startState
  let single: { fromA: number; toA: number; inserted: string } | null = null
  let count = 0
  tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    count++
    single = { fromA, toA, inserted: inserted.toString() }
  })
  if (count !== 1 || !single) return tr
  const { fromA, toA, inserted } = single as { fromA: number; toA: number; inserted: string }
  if (deleting && !inserted && toA === fromA + 1 && start.doc.sliceString(fromA, toA) === '\n') {
    const below = start.doc.lineAt(toA)
    const fence = fenceAt(start, toA)
    if (fence && below.number === fence.open.number + 1) {
      if (fence.close && !fenceHasCode(start, fence)) {
        return {
          changes: { from: fence.open.from, to: fence.close.to, insert: '' },
          selection: EditorSelection.cursor(fence.open.from),
          scrollIntoView: true,
          userEvent: 'delete.backward',
        }
      }
      return []
    }
    const prev = start.doc.lineAt(fromA)
    const above = fenceAt(start, prev.from)
    if (above && above.close && above.close.number === prev.number) {
      const lines = contentLines(start, above)
      return { selection: EditorSelection.cursor(lines ? start.doc.line(lines.last).to : above.open.to), annotations: placed }
    }
    return tr
  }
  if (typing && fromA === toA && inserted) {
    const fence = fenceAt(start, fromA)
    if (!fence) return tr
    const line = start.doc.lineAt(fromA)
    if (fence.close && line.number === fence.close.number) {
      const text = '\n' + inserted
      return { changes: { from: line.to, insert: text }, selection: EditorSelection.cursor(line.to + text.length), scrollIntoView: true, userEvent: 'input.type' }
    }
    if (line.number === fence.open.number && !fence.info && fromA <= fence.markEnd) {
      const at = fence.open.to + 1
      if (at <= start.doc.length && (!fence.close || fence.close.number > fence.open.number + 1)) {
        return { changes: { from: at, insert: inserted }, selection: EditorSelection.cursor(at + inserted.length), scrollIntoView: true, userEvent: 'input.type' }
      }
    }
  }
  return tr
})

// --- 4. visible edges ---

class FenceLabel extends WidgetType {
  constructor(readonly text: string) { super() }
  eq(other: FenceLabel): boolean { return other.text === this.text }
  toDOM(): HTMLElement {
    const el = document.createElement('span')
    el.className = 'ios-fence-label'
    el.setAttribute('aria-hidden', 'true')
    el.contentEditable = 'false'
    el.textContent = this.text
    return el
  }
  ignoreEvent(): boolean { return false }
}

function zh(): boolean {
  return (navigator.language || '').toLowerCase().startsWith('zh')
}

function buildEdges(view: EditorView): DecorationSet {
  const { state } = view
  const ranges: ReturnType<Decoration['range']>[] = []
  const label = zh() ? '代码块' : 'Code'
  for (const { from, to } of view.visibleRanges) {
    syntaxTree(state).iterate({
      from,
      to,
      enter(node) {
        if (node.name !== 'FencedCode') return
        const open = state.doc.lineAt(node.from)
        const info = node.node.getChild('CodeInfo')
        ranges.push(Decoration.line({ class: 'ios-fence-open' }).range(open.from))
        if (!info) {
          const mark = node.node.firstChild
          const at = mark?.name === 'CodeMark' ? mark.to : open.from
          ranges.push(Decoration.widget({ widget: new FenceLabel(label), side: 1 }).range(at))
        }
        const last = node.node.lastChild
        if (last?.name === 'CodeMark' && last.from > open.to) {
          ranges.push(Decoration.line({ class: 'ios-fence-close' }).range(state.doc.lineAt(last.from).from))
        }
        return false
      },
    })
  }
  return Decoration.set(ranges, true)
}

const fenceEdges = ViewPlugin.fromClass(class {
  decorations: DecorationSet
  constructor(view: EditorView) { this.decorations = buildEdges(view) }
  update(update: ViewUpdate) {
    if (update.docChanged || update.viewportChanged || syntaxTree(update.startState) !== syntaxTree(update.state)) {
      this.decorations = buildEdges(update.view)
    }
  }
}, { decorations: (plugin) => plugin.decorations })

export function iosBlockEdges(): Extension {
  watchEnterKeys()
  return [
    Prec.highest(keymap.of([
      { key: 'Enter', run: enterKey },
      { key: 'Backspace', run: backspaceAtFence },
    ])),
    enterEvents,
    caretPlacement,
    fenceGuard,
    enterGuard,
    fenceEdges,
  ]
}
