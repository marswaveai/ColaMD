// 源码模式的编辑命令与右键菜单（#163）。
//
// 源码模式是一个普通文本框，不是 CodeMirror。为了让右键菜单、菜单栏的格式与标题命令在两种模式下
// 是同一套（design.md「右键菜单」：源码模式用同一份菜单），这里放一个不挂到页面上的 EditorView，
// 文本和选区随时从文本框同步过去，命令照常在它上面执行；它改了什么，再用文本框自己的编辑动作
// （execCommand insertText）写回去，这样输入事件、脏标记和撤销历史都和用户亲手改的一样，一步撤销。

import { Annotation, Compartment, EditorSelection, EditorState, StateEffect, type Transaction } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { isMenuKey, isSecondaryPress, placeCaret, runEditorCommand, showContextMenu } from './context-menu'
import { registerSurface } from './surfaces'
import { runFormatCommand, type FormatCommandId } from './format-commands'
import { createState } from './state'
import { tableCommand, type TableCommandId } from './table-commands'

/** 从文本框同步过来的事务：不再写回文本框。 */
const fromTextarea = Annotation.define<boolean>()
const readOnlySlot = new Compartment()

export interface SourceSurface {
  /** 菜单栏的编辑命令（转换为标题等） */
  runCommand(id: string): void
  /** 菜单栏的格式命令（⌘B 等）：只在文本框有焦点时作用 */
  runFormat(id: FormatCommandId): void
}

export interface SourceSurfaceOptions {
  /** 源码模式是不是正开着 */
  active(): boolean
  /** 跳到文内标题（`[x](#标题)` 的「打开链接」） */
  jumpToHeading(fragment: string): void
}

export function bindSourceSurface(textarea: HTMLTextAreaElement, options: SourceSurfaceOptions): SourceSurface {
  const host = document.createElement('div')
  const view = new EditorView({
    state: withReadOnly(createState(textarea.value), textarea.readOnly),
    parent: host,
    dispatchTransactions: (trs, v) => {
      v.update(trs)
      const own = trs.filter(tr => !tr.annotation(fromTextarea))
      if (own.length) writeBack(textarea, own, v.state)
    },
  })

  /** 把文本框当前的文本和选区搬到后台视图。文本没变就只动选区，文档对象保持同一个。 */
  function sync(): void {
    const value = textarea.value
    const doc = view.state.doc
    const old = doc.length === value.length && doc.toString() === value ? null : doc.toString()
    const selection = textareaSelection(textarea, value.length)
    const readOnly = textarea.readOnly
    if (old === null && view.state.selection.eq(selection) && view.state.readOnly === readOnly) return
    const spec: Parameters<EditorView['dispatch']>[0] = { selection, annotations: [fromTextarea.of(true)] }
    if (old !== null) spec.changes = diff(old, value)
    if (view.state.readOnly !== readOnly) spec.effects = readOnlySlot.reconfigure(EditorState.readOnly.of(readOnly))
    view.dispatch(spec)
  }

  registerSurface(view, {
    visible: options.active,
    sync,
    focus: () => textarea.focus({ preventScroll: true }),
    element: () => textarea,
    jumpToHeading: options.jumpToHeading,
  })

  // 输入法组字中右键：先提交组字（失焦再聚焦），再读文本框。否则命令改完，上屏会把结果盖掉。
  let composing = false
  textarea.addEventListener('compositionstart', () => { composing = true })
  textarea.addEventListener('compositionend', () => { composing = false })
  function commitComposition(): void {
    if (!composing) return
    textarea.blur()
    textarea.focus({ preventScroll: true })
    composing = false
  }

  let selectionBeforeMenu: EditorSelection | null = null
  textarea.addEventListener('mousedown', (event) => {
    if (!isSecondaryPress(event)) return
    // 和正文一样：右键不让浏览器移动光标或选词，光标放在哪由菜单决定
    event.preventDefault()
    commitComposition()
    textarea.focus({ preventScroll: true })
    sync()
    selectionBeforeMenu = view.state.selection
  }, true)
  textarea.addEventListener('contextmenu', (event) => {
    event.preventDefault()
    commitComposition()
    sync()
    const before = selectionBeforeMenu ?? view.state.selection
    selectionBeforeMenu = null
    const pos = caretAt(textarea, event.clientX, event.clientY)
    placeCaret(view, pos, before)
    void showContextMenu(view, pos ?? view.state.selection.main.head)
  })
  textarea.addEventListener('keydown', (event) => {
    if (isMenuKey(event)) {
      event.preventDefault()
      commitComposition()
      sync()
      void showContextMenu(view, view.state.selection.main.head, caretCoords(textarea))
      return
    }
    // 表格菜单上显示的快捷键（⌥↑ / ⌥↓ 移动行，⌘↩ / ⇧⌘↩ 插入行），源码模式也要真的能用
    // 能不能执行由表格命令自己判断（它会把语法树解析到整张表），不用惰性的树先挡一道：
    // 长文档里还没解析到的表格会被误判成「不在表格里」
    const command = tableShortcut(event)
    if (!command || event.isComposing) return
    sync()
    if (!tableCommand(view.state, command)) return
    event.preventDefault()
    runEditorCommand(view, `table:${command}`)
  })

  return {
    runCommand(id) { sync(); runEditorCommand(view, id) },
    runFormat(id) {
      if (textarea.ownerDocument.activeElement !== textarea) return
      sync()
      runFormatCommand(view, id)
    },
  }
}

/** 表格菜单项旁边显示的快捷键（见 shared/editor-menu.ts 的 EDITOR_MENU_ACCELERATORS）。 */
function tableShortcut(event: KeyboardEvent): TableCommandId | null {
  const mod = isMacPlatform ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
  if (event.key === 'Enter' && mod && !event.altKey) return event.shiftKey ? 'rowAbove' : 'rowBelow'
  if (event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
    if (event.key === 'ArrowUp') return 'moveRowUp'
    if (event.key === 'ArrowDown') return 'moveRowDown'
  }
  return null
}

const isMacPlatform = navigator.platform.toUpperCase().includes('MAC')

/** 后台视图带上只读开关（文本框只读时命令不改字），之后用 readOnlySlot.reconfigure 切换。 */
function withReadOnly(state: EditorState, readOnly: boolean): EditorState {
  return state.update({ effects: StateEffect.appendConfig.of(readOnlySlot.of(EditorState.readOnly.of(readOnly))) }).state
}

function textareaSelection(textarea: HTMLTextAreaElement, length: number): EditorSelection {
  const from = Math.min(textarea.selectionStart, length)
  const to = Math.min(textarea.selectionEnd, length)
  return textarea.selectionDirection === 'backward' ? EditorSelection.single(to, from) : EditorSelection.single(from, to)
}

/** 两段文本之间的最小替换（公共前缀、公共后缀之外的那一段），让后台视图的语法树增量更新。 */
function diff(before: string, after: string): { from: number; to: number; insert: string } {
  let start = 0
  const max = Math.min(before.length, after.length)
  while (start < max && before.charCodeAt(start) === after.charCodeAt(start)) start++
  let end = 0
  while (end < max - start && before.charCodeAt(before.length - 1 - end) === after.charCodeAt(after.length - 1 - end)) end++
  return { from: start, to: before.length - end, insert: after.slice(start, after.length - end) }
}

/**
 * 命令改了后台视图：把改动合成一段替换写回文本框（文本框的撤销只认一次编辑），再同步选区。
 * 只动了选区（编辑链接选中网址、复制表格时选中整张表）就只同步选区。
 */
function writeBack(textarea: HTMLTextAreaElement, trs: readonly Transaction[], state: EditorState): void {
  const changed = trs.filter(tr => tr.docChanged)
  if (changed.length) {
    let changes = changed[0].changes
    for (const tr of changed.slice(1)) changes = changes.compose(tr.changes)
    let fromA = Infinity
    let toA = -1
    changes.iterChangedRanges((from, to) => { fromA = Math.min(fromA, from); toA = Math.max(toA, to) })
    if (toA >= 0) {
      const toB = toA + changes.newLength - changes.length
      const insert = state.doc.sliceString(fromA, toB)
      textarea.focus({ preventScroll: true })
      textarea.setSelectionRange(fromA, toA)
      const owner = textarea.ownerDocument
      const done = insert ? owner.execCommand('insertText', false, insert) : owner.execCommand('delete', false)
      if (!done) {
        textarea.setRangeText(insert, fromA, toA, 'end')
        textarea.dispatchEvent(new Event('input', { bubbles: true }))
      }
    }
  }
  const main = state.selection.main
  textarea.setSelectionRange(main.from, main.to, main.head < main.anchor ? 'backward' : 'forward')
}

/** 文本框里鼠标下的位置。浏览器给不出来时为 null（右键就按当前光标处理）。 */
function caretAt(textarea: HTMLTextAreaElement, x: number, y: number): number | null {
  const doc = textarea.ownerDocument as Document & { caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null }
  const position = doc.caretPositionFromPoint?.(x, y)
  if (position && position.offsetNode === textarea) return Math.min(position.offset, textarea.value.length)
  return null
}

/**
 * 文本框里光标的屏幕坐标（键盘呼出菜单时菜单出在这里）。文本框不提供这个接口，
 * 用一个排版完全相同的镜像元素量出来：同样的字体、宽度、换行规则，光标前的文字后面放一个标记。
 */
function caretCoords(textarea: HTMLTextAreaElement): { x: number; y: number } | undefined {
  const style = getComputedStyle(textarea)
  const mirror = document.createElement('div')
  for (const name of ['boxSizing', 'width', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'borderTopWidth', 'borderRightWidth',
    'borderBottomWidth', 'borderLeftWidth', 'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'letterSpacing', 'lineHeight', 'tabSize',
    'textIndent', 'wordSpacing', 'wordBreak', 'overflowWrap'] as const) {
    mirror.style[name] = style[name]
  }
  mirror.style.position = 'absolute'
  mirror.style.visibility = 'hidden'
  mirror.style.whiteSpace = 'pre-wrap'
  mirror.style.top = '0'
  mirror.style.left = '-9999px'
  // 光标在选区的哪一头：反向选区时在前端
  const head = textarea.selectionDirection === 'backward' ? textarea.selectionStart : textarea.selectionEnd
  mirror.textContent = textarea.value.slice(0, head)
  const marker = document.createElement('span')
  marker.textContent = '​'
  mirror.appendChild(marker)
  document.body.appendChild(mirror)
  const lineHeight = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.5
  const top = marker.offsetTop - textarea.scrollTop
  const left = marker.offsetLeft - textarea.scrollLeft
  mirror.remove()
  const rect = textarea.getBoundingClientRect()
  if (top < 0 || top > rect.height) return undefined
  return { x: Math.round(rect.left + left), y: Math.round(rect.top + top + lineHeight) }
}
