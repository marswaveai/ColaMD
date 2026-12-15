// Touch editing commands for the keyboard accessory bar.
//
// The desktop format commands are built for a mouse and a keyboard: they return
// early without `view.hasFocus` and when the selection is empty, and they have no
// heading, task, quote, fence or table at all (format-commands.ts). A finger on an
// accessory button needs the opposite: it always lands, an empty caret still
// inserts something useful, and the caret ends up where the next keystroke goes.
//
// Every command is written once against a tiny text target, so it behaves the same
// in the rendered view (CodeMirror) and in source mode (the textarea).

import { EditorSelection } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { undo as cmUndo, redo as cmRedo } from '@codemirror/commands'

export type MobileCommandId =
  | 'undo'
  | 'redo'
  | 'heading'
  | 'setHeading'
  | 'task'
  | 'quote'
  | 'codeBlock'
  | 'insertLink'
  | 'table'
  | 'bold'
  | 'italic'
  | 'strike'
  | 'highlight'

export const MOBILE_COMMANDS: readonly MobileCommandId[] = [
  'undo', 'redo', 'heading', 'setHeading', 'task', 'quote', 'codeBlock', 'insertLink', 'table',
  'bold', 'italic', 'strike', 'highlight',
]

export function isMobileCommand(id: unknown): id is MobileCommandId {
  return typeof id === 'string' && (MOBILE_COMMANDS as readonly string[]).includes(id)
}

/** The smallest surface a command needs: the text, the selection, one edit. */
export interface TextTarget {
  readonly text: string
  readonly from: number
  readonly to: number
  /** Replace [from, to) with `insert`, then select [selFrom, selTo] in the new text. */
  edit(from: number, to: number, insert: string, selFrom: number, selTo: number): void
  undo(): void
  redo(): void
}

export function cmTarget(view: EditorView): TextTarget {
  const main = view.state.selection.main
  return {
    text: view.state.doc.toString(),
    from: main.from,
    to: main.to,
    edit(from, to, insert, selFrom, selTo) {
      view.dispatch({
        changes: { from, to, insert },
        selection: EditorSelection.range(selFrom, selTo),
        scrollIntoView: true,
        userEvent: 'input',
      })
      // An accessory button never takes focus, but a command fired from the
      // hardware keyboard menu or after a scroll may find the view blurred.
      if (!view.hasFocus) view.focus()
    },
    undo: () => { cmUndo(view) },
    redo: () => { cmRedo(view) },
  }
}

export function textareaTarget(ta: HTMLTextAreaElement): TextTarget {
  return {
    text: ta.value,
    from: ta.selectionStart,
    to: ta.selectionEnd,
    edit(from, to, insert, selFrom, selTo) {
      if (document.activeElement !== ta) ta.focus({ preventScroll: true })
      ta.setSelectionRange(from, to)
      // execCommand keeps the edit on the textarea's own undo stack; setRangeText
      // would make it un-undoable. Fall back only if WebKit refuses.
      const ok = typeof document.execCommand === 'function' && document.execCommand('insertText', false, insert)
      if (!ok) {
        ta.setRangeText(insert, from, to, 'end')
        ta.dispatchEvent(new Event('input', { bubbles: true }))
      }
      ta.setSelectionRange(selFrom, selTo)
    },
    undo: () => { ta.focus({ preventScroll: true }); document.execCommand('undo') },
    redo: () => { ta.focus({ preventScroll: true }); document.execCommand('redo') },
  }
}

// --- line helpers ---

interface LineSpan { from: number; to: number; text: string }

function linesIn(text: string, from: number, to: number): LineSpan[] {
  // lastIndexOf clamps a negative start to 0 and would find a newline sitting at
  // offset 0, skipping the first (blank) line entirely.
  const start = from > 0 ? text.lastIndexOf('\n', from - 1) + 1 : 0
  // A selection that ends right at the start of a line does not include that line.
  const endProbe = to > from && text[to - 1] === '\n' ? to - 1 : to
  let end = text.indexOf('\n', endProbe)
  if (end < 0) end = text.length
  const spans: LineSpan[] = []
  let cursor = start
  while (cursor <= end) {
    let lineEnd = text.indexOf('\n', cursor)
    if (lineEnd < 0 || lineEnd > end) lineEnd = end
    spans.push({ from: cursor, to: lineEnd, text: text.slice(cursor, lineEnd) })
    if (lineEnd >= end) break
    cursor = lineEnd + 1
  }
  return spans
}

/** Rewrite every selected line with `map`, keep the caret on the same text. */
function mapLines(target: TextTarget, map: (line: string, index: number, all: string[]) => string): void {
  const spans = linesIn(target.text, target.from, target.to)
  const blockFrom = spans[0].from
  const blockTo = spans[spans.length - 1].to
  const originals = spans.map(span => span.text)
  const next = originals.map((line, index) => map(line, index, originals))
  const insert = next.join('\n')
  if (insert === originals.join('\n')) return
  if (spans.length === 1) {
    // Single line: shift the caret by how much the prefix grew or shrank, so the
    // text the user was looking at stays under the caret.
    const delta = next[0].length - originals[0].length
    const clamp = (pos: number) => Math.min(blockFrom + next[0].length, Math.max(blockFrom, pos + delta))
    const anchor = clamp(target.from)
    target.edit(blockFrom, blockTo, insert, anchor, target.from === target.to ? anchor : clamp(target.to))
    return
  }
  target.edit(blockFrom, blockTo, insert, blockFrom, blockFrom + insert.length)
}

const QUOTE_RE = /^(\s*(?:>\s?)*)/
const HEADING_RE = /^(#{1,6})[ \t]+/
const TASK_RE = /^(\s*)([-*+]|\d+[.)])[ \t]+\[[ xX]\][ \t]?/
const BULLET_RE = /^(\s*)([-*+]|\d+[.)])[ \t]+/

function splitQuote(line: string): [string, string] {
  const quote = QUOTE_RE.exec(line)?.[1] ?? ''
  return [quote, line.slice(quote.length)]
}

// --- commands ---

/** The heading level of a line (0 = body text). */
export function headingLevelOf(line: string): number {
  const match = HEADING_RE.exec(splitQuote(line)[1])
  return match ? match[1].length : 0
}

function withHeading(line: string, level: number): string {
  const [quote, body] = splitQuote(line)
  const match = HEADING_RE.exec(body)
  let rest = match ? body.slice(match[0].length) : body
  // A heading is one line of text: a list or task marker would make `# - [ ] x`.
  if (level > 0) rest = rest.replace(TASK_RE, '$1').replace(BULLET_RE, '$1').replace(/^\s+/, '')
  return quote + (level ? '#'.repeat(level) + ' ' : '') + rest
}

/** Hardware shortcut / legacy key: cycles H1 → … → H6 → body text. */
function heading(target: TextTarget): void {
  mapLines(target, (line) => withHeading(line, (headingLevelOf(line) + 1) % 7))
}

/** The format panel: 标题 1–6, or 0 for 正文. Blank lines in a selection stay blank. */
function setHeading(target: TextTarget, level: number): void {
  const clamped = Math.max(0, Math.min(6, Math.trunc(level)))
  const spans = linesIn(target.text, target.from, target.to)
  mapLines(target, (line) => (spans.length > 1 && !line.trim()) ? line : withHeading(line, clamped))
}

/** `- [ ]` makes a line a task; on a task it turns it back into plain text. */
function task(target: TextTarget): void {
  mapLines(target, (line, _index, all) => {
    const [quote, body] = splitQuote(line)
    // Blank lines do not count either way, but at least one line must carry the
    // marker: on an empty draft "every line is a task" is vacuously true and the
    // key would do nothing.
    const bodies = all.map(l => splitQuote(l)[1])
    const allTasks = bodies.some(b => TASK_RE.test(b)) && bodies.every(b => TASK_RE.test(b) || b.trim() === '')
    if (allTasks) {
      const match = TASK_RE.exec(body)
      return match ? quote + match[1] + body.slice(match[0].length) : line
    }
    if (TASK_RE.test(body)) return line
    const bullet = BULLET_RE.exec(body)
    if (bullet) return quote + bullet[1] + '- [ ] ' + body.slice(bullet[0].length)
    const indent = /^\s*/.exec(body)?.[0] ?? ''
    return quote + indent + '- [ ] ' + body.slice(indent.length)
  })
}

/** `>` adds a quote level; if every line is already quoted it removes one. */
function quote(target: TextTarget): void {
  const spans = linesIn(target.text, target.from, target.to)
  const quoted = (text: string) => /^\s*>/.test(text)
  const allQuoted = spans.some(span => quoted(span.text)) && spans.every(span => quoted(span.text) || span.text.trim() === '')
  mapLines(target, (line) => {
    if (allQuoted) return line.replace(/^(\s*)>\s?/, '$1')
    return '> ' + line
  })
}

/** What an empty caret gets: a word to type over, never a bare pair of marks. */
function placeholderFor(mark: string): string {
  const zh = (navigator.language || '').toLowerCase().startsWith('zh')
  switch (mark) {
    case '**': return zh ? '粗体' : 'bold'
    case '*': return zh ? '斜体' : 'italic'
    case '~~': return zh ? '删除线' : 'strikethrough'
    default: return zh ? '高亮' : 'highlight'
  }
}

/**
 * Wrap the selection in `mark`, or unwrap it.
 *
 * An empty caret never gets a bare pair: `~~` + `~~` at the start of a line is
 * `~~~~`, which CommonMark reads as a code fence that swallows the rest of the
 * document (2026-12-15 真机：空行点删除线吞掉后续全部输入), and a bare `====`
 * under a paragraph turns it into a heading. Instead the caret gets
 * `~~删除线~~` with the word selected: the first keystroke (or pinyin) replaces
 * it and the span renders from the start.
 */
function wrapInline(target: TextTarget, mark: string): void {
  const { text, from, to } = target
  const n = mark.length
  if (from === to) {
    // Caret right inside an empty pair (an old document): drop the pair.
    if (text.slice(from - n, from) === mark && text.slice(from, from + n) === mark) {
      target.edit(from - n, from + n, '', from - n, from - n)
      return
    }
    const word = placeholderFor(mark)
    target.edit(from, to, mark + word + mark, from + n, from + n + word.length)
    return
  }
  const selected = text.slice(from, to)
  if (selected.length >= 2 * n && selected.startsWith(mark) && selected.endsWith(mark)) {
    const inner = selected.slice(n, -n)
    target.edit(from, to, inner, from, from + inner.length)
    return
  }
  if (text.slice(from - n, from) === mark && text.slice(to, to + n) === mark) {
    target.edit(from - n, to + n, selected, from - n, to - n)
    return
  }
  // `** bold **` does not render: spaces at the edges stay outside the marks.
  const lead = /^\s*/.exec(selected)?.[0].length ?? 0
  const trail = /\s*$/.exec(selected.slice(lead))?.[0].length ?? 0
  const core = selected.slice(lead, selected.length - trail)
  if (!core) {
    const word = placeholderFor(mark)
    target.edit(to, to, mark + word + mark, to + n, to + n + word.length)
    return
  }
  const innerFrom = from + lead
  const innerTo = innerFrom + core.length
  target.edit(innerFrom, innerTo, mark + core + mark, innerFrom + n, innerTo + n)
}

// --- Enter at block and span edges (shared by the rendered view and source mode) ---

const INLINE_MARKS = ['**', '~~', '==', '*'] as const

/** An odd number of `mark` before the caret on this line: a span is open. */
function spanOpen(before: string, mark: string): boolean {
  const scan = mark === '*' ? before.replace(/\*\*/g, '') : before
  return (scan.split(mark).length - 1) % 2 === 1
}

/**
 * The closing marks right after `offset` in `line` (`~~`, `==`, `**`, `*`, or a run
 * like `~~**`), as [end of the run, the run's text]; null when the caret does not
 * sit against a span's closing mark.
 */
export function closingRunAfter(line: string, offset: number): { end: number; run: string } | null {
  let p = offset
  let moved = true
  while (moved) {
    moved = false
    for (const mark of INLINE_MARKS) {
      if (line.startsWith(mark, p) && spanOpen(line.slice(0, p), mark)) {
        p += mark.length
        moved = true
        break
      }
    }
  }
  return p > offset ? { end: p, run: line.slice(offset, p) } : null
}

/** The opening marks that pair with a closing run: same marks, mirror order. */
function openerOf(run: string): string {
  const marks: string[] = []
  for (let i = 0; i < run.length;) {
    const mark = INLINE_MARKS.find(m => run.startsWith(m, i)) ?? run[i]
    marks.push(mark)
    i += mark.length
  }
  return marks.reverse().join('')
}

/**
 * Where Enter really goes when the caret (or the selection made by a format key)
 * touches a span's closing mark: after the marks, so `~~文字|~~` + Enter is
 * `~~文字~~` + a fresh plain line, never `~~文字` / `~~`. An empty pair
 * (`~~|~~`, old documents) is dropped instead: Enter there must not leave `~~~~`.
 * Returns the position to break at, and the range of an empty pair to remove.
 */
export function inlineEnterPoint(text: string, from: number, to: number): { at: number; drop?: [number, number] } | null {
  if (text.slice(from, to).includes('\n')) return null
  const lineStart = text.lastIndexOf('\n', from - 1) + 1
  let lineEnd = text.indexOf('\n', to)
  if (lineEnd < 0) lineEnd = text.length
  const line = text.slice(lineStart, lineEnd)
  const run = closingRunAfter(line, to - lineStart)
  if (!run) return null
  if (from === to) {
    const opener = openerOf(run.run)
    const off = to - lineStart
    if (line.slice(off - opener.length, off) === opener) {
      return { at: to - opener.length, drop: [to - opener.length, lineStart + run.end] }
    }
  }
  return { at: lineStart + run.end }
}

const FENCE_OPEN = /^( {0,3})(`{3,}|~{3,})(.*)$/

interface TextFence { open: number; close: number | null; marker: string }

/** Fenced code blocks in plain text, by line index (source mode has no syntax tree). */
function textFences(lines: string[]): TextFence[] {
  const fences: TextFence[] = []
  for (let i = 0; i < lines.length; i++) {
    const open = FENCE_OPEN.exec(lines[i])
    if (!open || (open[2][0] === '`' && open[3].includes('`'))) continue
    const marker = open[2]
    let close: number | null = null
    for (let j = i + 1; j < lines.length; j++) {
      const m = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(lines[j])
      if (m && m[1][0] === marker[0] && m[1].length >= marker.length) { close = j; break }
    }
    fences.push({ open: i, close, marker })
    if (close === null) break
    i = close
  }
  return fences
}

/** One edit Enter should make instead of a newline: replace [from, to) with insert, caret at `caret`. */
export interface EnterEdit { from: number; to: number; insert: string; caret: number }

/**
 * Source mode's Enter at an edge, the same rules as the rendered view
 * (ios-blocks.ts): on the empty last line of a code block that has code, leave
 * the block (closing an unclosed one); against a span's closing mark, break after it.
 */
export function planSourceEnter(text: string, from: number, to: number): EnterEdit | null {
  if (from === to) {
    const lines = text.split('\n')
    const starts: number[] = []
    let offset = 0
    for (const line of lines) { starts.push(offset); offset += line.length + 1 }
    let index = 0
    while (index + 1 < lines.length && starts[index + 1] <= from) index++
    for (const fence of textFences(lines)) {
      const last = fence.close === null ? lines.length - 1 : fence.close - 1
      if (index !== last || index <= fence.open + 1 || lines[index].trim()) continue
      const hasCode = lines.slice(fence.open + 1, last).some(line => line.trim())
      if (!hasCode) continue
      const blankFrom = starts[index] - 1
      if (fence.close === null) {
        const insert = '\n' + fence.marker + '\n'
        return { from: blankFrom, to: text.length, insert, caret: blankFrom + insert.length }
      }
      const closeText = lines[fence.close]
      const closeEnd = starts[fence.close] + closeText.length
      const nextBlank = fence.close + 1 < lines.length && !lines[fence.close + 1].trim()
      const insert = '\n' + closeText + (nextBlank ? '' : '\n')
      return { from: blankFrom, to: closeEnd, insert, caret: blankFrom + insert.length + (nextBlank ? 1 : 0) }
    }
  }
  const point = inlineEnterPoint(text, from, to)
  if (!point) return null
  if (point.drop) return { from: point.drop[0], to: point.drop[1], insert: '\n', caret: point.drop[0] + 1 }
  return { from: point.at, to: point.at, insert: '\n', caret: point.at + 1 }
}

/** Put `block` on lines of its own: break before and after if the caret is mid-line. */
function insertBlock(target: TextTarget, build: (selected: string) => { text: string; caret: [number, number] }): void {
  const { text, from, to } = target
  const lineStart = text.lastIndexOf('\n', from - 1) + 1
  let lineEnd = text.indexOf('\n', to)
  if (lineEnd < 0) lineEnd = text.length
  const before = text.slice(lineStart, from)
  const after = text.slice(to, lineEnd)
  const selected = text.slice(from, to)
  const block = build(selected)
  const lead = before.trim() === '' ? '' : '\n\n'
  const trail = after.trim() === '' ? '' : '\n\n'
  // Keep a blank line between the block and a neighbouring paragraph.
  const prevLineBlank = lineStart === 0 || text.slice(Math.max(0, lineStart - 2), lineStart) === '\n\n'
  const leadBreak = lead || (before.trim() === '' && !prevLineBlank && lineStart > 0 ? '\n' : '')
  const insert = leadBreak + block.text + trail
  const replaceFrom = before.trim() === '' ? lineStart : from
  const replaceTo = after.trim() === '' ? lineEnd : to
  const base = replaceFrom + leadBreak.length
  target.edit(replaceFrom, replaceTo, insert, base + block.caret[0], base + block.caret[1])
}

function codeBlock(target: TextTarget): void {
  // A block that would end the document gets a paragraph line after it: in the
  // rendered view the closing fence is hidden, and without a line below there is
  // nowhere to tap to leave the block (ios-blocks.ts).
  const { text, to } = target
  let lineEnd = text.indexOf('\n', to)
  if (lineEnd < 0) lineEnd = text.length
  const endsDocument = text.slice(lineEnd).trim() === ''
  insertBlock(target, (selected) => {
    const body = selected.replace(/\n$/, '')
    const fenced = '```\n' + body + '\n```'
    const textOut = endsDocument ? fenced + '\n' : fenced
    // Empty fence: caret on the blank line inside. With a selection: keep it selected.
    return body ? { text: textOut, caret: [4, 4 + body.length] } : { text: textOut, caret: [4, 4] }
  })
}

/** Destination as Markdown can carry it: spaces and brackets would end the link early. */
export function linkDestination(url: string): string {
  const trimmed = url.trim()
  return trimmed.replace(/[ ()<>]/g, (ch) => encodeURIComponent(ch))
}

/** Label text as Markdown can carry it: a bare `]` or `[` would end or nest the label. */
function linkLabel(label: string): string {
  return label.replace(/\n+/g, ' ').replace(/([[\]\\])/g, '\\$1')
}

/**
 * `[label](url)` from the native link sheet, over [from, to] as it was when the
 * sheet opened (clamped, since the text may have moved by a few characters).
 * The caret lands after the link, outside it, so typing continues as plain text.
 */
function insertLink(target: TextTarget, payload: Record<string, unknown>): void {
  const url = typeof payload.url === 'string' ? linkDestination(payload.url) : ''
  if (!url) return
  const rawLabel = typeof payload.text === 'string' && payload.text.trim() ? payload.text : String(payload.url)
  const length = target.text.length
  const from = Math.max(0, Math.min(length, typeof payload.from === 'number' ? payload.from : target.from))
  const to = Math.max(from, Math.min(length, typeof payload.to === 'number' ? payload.to : target.to))
  const insert = `[${linkLabel(rawLabel.trim())}](${url})`
  const caret = from + insert.length
  target.edit(from, to, insert, caret, caret)
}

function table(target: TextTarget): void {
  const zh = (navigator.language || '').toLowerCase().startsWith('zh')
  const [a, b] = zh ? ['列 1', '列 2'] : ['Column 1', 'Column 2']
  insertBlock(target, () => {
    const head = `| ${a} | ${b} |`
    const text = `${head}\n| --- | --- |\n|  |  |`
    // Select the first header cell so typing replaces it.
    return { text, caret: [2, 2 + a.length] }
  })
}

export function runMobileCommand(target: TextTarget, id: MobileCommandId, payload: Record<string, unknown> = {}): void {
  switch (id) {
    case 'undo': target.undo(); return
    case 'redo': target.redo(); return
    case 'heading': heading(target); return
    case 'setHeading': setHeading(target, Number(payload.level ?? 0)); return
    case 'task': task(target); return
    case 'quote': quote(target); return
    case 'codeBlock': codeBlock(target); return
    case 'insertLink': insertLink(target, payload); return
    case 'table': table(target); return
    case 'bold': wrapInline(target, '**'); return
    case 'italic': wrapInline(target, '*'); return
    case 'strike': wrapInline(target, '~~'); return
    case 'highlight': wrapInline(target, '=='); return
  }
}
