import { ChangeSet, Text } from '@codemirror/state'
import { BULLET_INDENT, adjustLeadEdit } from './list-model'

export function bindSourceTab(source: HTMLTextAreaElement): void {
  let transferFocus = false
  source.addEventListener('blur', () => { transferFocus = false })
  source.addEventListener('keydown', event => {
    // 与渲染编辑器一致，Escape 后仍可以用 Tab 离开文本区。
    if (event.key === 'Escape') {
      transferFocus = true
      return
    }
    const allowFocus = transferFocus
    transferFocus = false
    if (event.key !== 'Tab' || allowFocus || event.defaultPrevented || event.isComposing
      || event.metaKey || event.ctrlKey || event.altKey || source.readOnly) return
    event.preventDefault()
    const { value, selectionStart: start, selectionEnd: end, selectionDirection } = source
    const owner = source.ownerDocument
    // 走文本框的原生编辑事务，保留 input 事件和撤销历史。
    if (!event.shiftKey && start === end) {
      owner.execCommand('insertText', false, '\t')
      return
    }

    const from = start === 0 ? 0 : value.lastIndexOf('\n', start - 1) + 1
    const last = end > start && value[end - 1] === '\n' ? end - 1 : end
    const newline = value.indexOf('\n', last)
    const to = newline < 0 ? value.length : newline
    const lines = value.slice(from, to).split('\n')
    const block = Text.of(lines)
    const edits = []
    let offset = 0
    for (const line of lines) {
      if (event.shiftKey) {
        const lead = /^[ \t]*/.exec(line)![0]
        const edit = adjustLeadEdit(lead, -BULLET_INDENT, BULLET_INDENT)
        if (edit.removeChars > 0) edits.push({ from: offset, to: offset + edit.removeChars, insert: edit.replaceWith })
      } else {
        edits.push({ from: offset, insert: ' '.repeat(BULLET_INDENT) })
      }
      offset += line.length + 1
    }
    if (edits.length === 0) return
    const changes = ChangeSet.of(edits, block.length)
    const replacement = changes.apply(block).toString()
    source.setSelectionRange(from, to)
    if (owner.execCommand(replacement ? 'insertText' : 'delete', false, replacement)) {
      const nextEnd = end > to ? end + changes.newLength - block.length : from + changes.mapPos(end - from, 1)
      source.setSelectionRange(from + changes.mapPos(start - from, 1), nextEnd, selectionDirection)
    } else {
      source.setSelectionRange(start, end, selectionDirection)
    }
  })
}
