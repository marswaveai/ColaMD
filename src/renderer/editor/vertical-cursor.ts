import { EditorSelection, type SelectionRange } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'

/** 改落点时只换位置和必要的贴边方向。目标列是相对内容区的像素距离，不能从短行重新量。 */
export function relocateCursor(range: SelectionRange, head: number, assoc: number = range.assoc): SelectionRange {
  return EditorSelection.cursor(head, assoc, range.bidiLevel ?? undefined, range.goalColumn)
}

/** CM 越过原子区间会新建一个没有目标列的光标。这时仍按出发位置量，和 moveVertically 一致。 */
export function verticalGoal(view: EditorView, range: SelectionRange, direction: 1 | -1): number | undefined {
  if (range.goalColumn !== undefined) return range.goalColumn
  const caret = view.coordsAtPos(range.head, range.assoc || direction)
  return caret ? caret.left - view.contentDOM.getBoundingClientRect().left : undefined
}
