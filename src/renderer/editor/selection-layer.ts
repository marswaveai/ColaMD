// 选区与三击选行修复：
//
// CodeMirror 6 内置的 `drawSelection()` 有两处会跟排版样式打架：
//   1. `RectangleMarker.forRange` 只取文档第一个 `.cm-line`（通常是普通段落，padding-left: 0）
//      的左边界当全篇基准。于是任何带缩进的行（列表、引用、代码块）一旦折行，第二行起的选区
//      色带就会往左捅到空白区；更糟的是当选区终点恰好落在下一行行首（没有选中下一行任何字）
//      时，它会在下一行左边的空白区域画出一块多余色带。
//   2. 默认三击选行会把行尾换行符 `\n` 一并包进选区（终点落到下一行行首），导致只选当前行时
//      牵连下一行，直接输入替换还会把下一行粘上来。
//
// 这里保留官方 `drawSelection()` 里的光标层与原生选区隐藏，只把选区绘制层换成按每一行
// 自身内边距计算的逐行绘制，并把三击选行改为只选当前行内容（不吞换行符）。

import { EditorSelection, type Extension, type SelectionRange } from '@codemirror/state'
import { Direction, EditorView, RectangleMarker, drawSelection, layer } from '@codemirror/view'
import { hiddenFenceTailAt } from './live-preview'
import { inParagraphSeparator } from './paragraph-layout'

const SPECIAL_BLOCK_SELECTOR = '.cm-md-table-widget, .cm-md-mermaid, .cm-md-math-block, .cm-md-html-block'

function lineElementAt(view: EditorView, pos: number): HTMLElement | null {
  try {
    const { node } = view.domAtPos(pos)
    const el = node instanceof Element ? node : node.parentElement
    return el?.closest('.cm-line') as HTMLElement | null
  } catch {
    return null
  }
}

function makePiece(
  left: number,
  top: number,
  right: number,
  bottom: number,
  baseLeft: number,
  baseTop: number,
): RectangleMarker | null {
  const width = Math.max(0, right - left)
  const height = Math.max(0, bottom - top)
  if (width <= 0 || height <= 0) return null
  return new RectangleMarker('cm-selectionBackground', left - baseLeft, top - baseTop, width, height)
}

function rangeMarkers(view: EditorView, range: SelectionRange): readonly RectangleMarker[] {
  if (range.empty) return []
  if (view.textDirection !== Direction.LTR) {
    return RectangleMarker.forRange(view, 'cm-selectionBackground', range)
  }

  const from = Math.max(range.from, view.viewport.from)
  const to = Math.min(range.to, view.viewport.to)
  if (from >= to) return []

  const doc = view.state.doc
  const firstLineNum = doc.lineAt(from).number
  const lastLineNum = doc.lineAt(to).number

  const scrollRect = view.scrollDOM.getBoundingClientRect()
  const scaleX = view.scaleX || 1
  const scaleY = view.scaleY || 1
  const baseLeft = scrollRect.left - view.scrollDOM.scrollLeft * scaleX
  const baseTop = scrollRect.top - view.scrollDOM.scrollTop * scaleY

  const markers: RectangleMarker[] = []

  for (let ln = firstLineNum; ln <= lastLineNum; ln++) {
    const line = doc.line(ln)
    const segFrom = Math.max(from, line.from)
    const segTo = Math.min(to, line.to)

    // 选区终点刚好停在下一行行首（只包含了上一行的换行符，没有选中这一行的任何字）：
    // 不在这一行画任何色带，避免缩进行左侧冒出一块多余的空白选区。
    if (ln > firstLineNum && segTo === line.from) continue

    // 折叠进上一段的源码行可能还带有引用标记或缩进，不单独画选区。
    if (inParagraphSeparator(view.state, line.from)) continue
    // 收起的围栏行映射到上一行代码的末尾，重复绘制会让行尾选区加深。
    // 空块仍保留输入行，atomEnd 还可能包含下一行的起点。
    const tail = hiddenFenceTailAt(view.state, line.from)
    if (tail && (!tail.empty || tail.draft) && line.from > tail.codeEnd && line.from <= tail.fenceEnd) continue
    const lineEl = lineElementAt(view, segFrom)
    if (!lineEl) continue

    const lineRect = lineEl.getBoundingClientRect()
    if (lineRect.height <= 0) continue

    // 双向文字两端可能反序，且隐藏定界符的坐标可能在整个词的另一侧。
    // 直接取浏览器实际排出的字形片段。表格各列独立折行，也不能用整行宽度推算。
    const table = lineEl.classList.contains('cm-md-table-row')
    if (segFrom < segTo && (table || view.bidiSpans(line).some(span => span.dir === Direction.RTL))) {
      const start = view.domAtPos(segFrom, 1), end = view.domAtPos(segTo, -1)
      const dom = document.createRange()
      dom.setStart(start.node, start.offset)
      dom.setEnd(end.node, end.offset)
      for (const rect of dom.getClientRects()) {
        const piece = makePiece(rect.left, rect.top, rect.right, rect.bottom, baseLeft, baseTop)
        if (piece) markers.push(piece)
      }
      continue
    }

    if (lineEl.querySelector(SPECIAL_BLOCK_SELECTOR)) {
      const sub = EditorSelection.range(segFrom, segTo)
      if (!sub.empty) {
        markers.push(...RectangleMarker.forRange(view, 'cm-selectionBackground', sub))
      }
      continue
    }

    const style = getComputedStyle(lineEl)
    const padLeft = Number.parseFloat(style.paddingLeft) || 0
    const padRight = Number.parseFloat(style.paddingRight) || 0
    const wrapLeft = lineRect.left + (Number.parseFloat(style.borderLeftWidth) || 0) + padLeft
    const lineRight = lineRect.right - (Number.parseFloat(style.borderRightWidth) || 0) - padRight
    const continuesPastLine = to > line.to

    // 被选区整体跨过的独立空行
    if (segFrom === segTo) {
      if (!continuesPastLine) continue
      const coords = view.coordsAtPos(segFrom, 1)
      if (!coords) continue
      const piece = makePiece(coords.left, coords.top, Math.max(coords.left + 6, lineRight), coords.bottom, baseLeft, baseTop)
      if (piece) markers.push(piece)
      continue
    }

    const startCoords = view.coordsAtPos(segFrom, 1)
    const endCoords = view.coordsAtPos(segTo, -1)
    if (!startCoords || !endCoords) continue

    // 同一视觉行
    if (Math.abs(endCoords.top - startCoords.top) < 4 && endCoords.left >= startCoords.left - 1) {
      const left = startCoords.left
      const right = continuesPastLine ? lineRight : endCoords.right
      const piece = makePiece(
        left,
        Math.min(startCoords.top, endCoords.top),
        right,
        Math.max(startCoords.bottom, endCoords.bottom),
        baseLeft,
        baseTop,
      )
      if (piece) markers.push(piece)
      continue
    }

    // 自动折行跨多条视觉行：首行从选区起点画到行右缘，折行后的每一行从本行 padding-left 起画。
    // line-height 带来的行间留白（如 1.9 行高约 8px）不是中间视觉行，按文字盒高判别后再把
    // 留白对半平分给上下两行，避免两行选区之间多出一条通栏细带。
    const glyphH = Math.max(1, startCoords.bottom - startCoords.top)
    const gap = endCoords.top - startCoords.bottom
    const hasMiddle = gap >= Math.max(12, glyphH * 0.75)
    let topBottom = startCoords.bottom
    let bottomTop = endCoords.top
    if (hasMiddle) {
      const halfLead = Math.max(0, (view.defaultLineHeight - glyphH) / 2)
      topBottom = startCoords.bottom + halfLead
      bottomTop = endCoords.top - halfLead
    } else if (topBottom < bottomTop) {
      topBottom = bottomTop = (topBottom + bottomTop) / 2
    }

    const topPiece = makePiece(startCoords.left, startCoords.top, lineRight, topBottom, baseLeft, baseTop)
    if (topPiece) markers.push(topPiece)

    if (hasMiddle) {
      const midPiece = makePiece(wrapLeft, topBottom, lineRight, bottomTop, baseLeft, baseTop)
      if (midPiece) markers.push(midPiece)
    }

    const bottomRight = continuesPastLine ? lineRight : endCoords.right
    const bottomPiece = makePiece(wrapLeft, bottomTop, bottomRight, endCoords.bottom, baseLeft, baseTop)
    if (bottomPiece) markers.push(bottomPiece)
  }

  return markers
}

const perLineSelectionLayer = layer({
  above: false,
  class: 'cm-selectionLayer',
  markers(view) {
    const markers: RectangleMarker[] = []
    for (const r of view.state.selection.ranges) {
      if (!r.empty) markers.push(...rangeMarkers(view, r))
    }
    return markers
  },
  update(update) {
    return update.docChanged || update.selectionSet || update.viewportChanged || update.geometryChanged
  },
})

/**
 * 替代 `drawSelection()`：复用官方的光标层、原生选区隐藏和配置，
 * 只将选区背景层替换为按每行自身内边距绘制的 `perLineSelectionLayer`。
 */
export function perLineDrawSelection(): Extension {
  const builtin = drawSelection()
  if (Array.isArray(builtin) && builtin.length === 5) {
    // @codemirror/view drawSelection() 返回 [selectionConfig, cursorLayer, selectionLayer, hideNativeSelection, nativeSelectionHidden]
    return [builtin[0], builtin[1], perLineSelectionLayer, builtin[3], builtin[4]]
  }
  return builtin
}

/**
 * 三击选中当前行（不包含行尾换行符），避免选区终点滑入下一行行首。
 * 放在 `tableEditing` 之后注册，表格内三击仍由表格模块接管。
 */
export const tripleClickLineSelection = EditorView.mouseSelectionStyle.of((view, event) => {
  if (event.button !== 0 || event.detail < 3 || event.altKey || event.metaKey || event.ctrlKey) return null
  const start = view.posAndSideAtCoords({ x: event.clientX, y: event.clientY }, false)
  const startLine = view.state.doc.lineAt(start.pos)
  let startFrom = startLine.from
  let startTo = startLine.to
  let startSel = view.state.selection

  return {
    update(update) {
      if (update.docChanged) {
        startFrom = update.changes.mapPos(startFrom, -1)
        startTo = update.changes.mapPos(startTo, 1)
        startSel = startSel.map(update.changes)
      }
    },
    get(current, extend, multiple) {
      const cur = view.posAndSideAtCoords({ x: current.clientX, y: current.clientY }, false)
      const curLine = view.state.doc.lineAt(cur.pos)
      const from = Math.min(startFrom, curLine.from)
      const to = Math.max(startTo, curLine.to)
      const range = curLine.from < startFrom
        ? EditorSelection.range(to, from)
        : EditorSelection.range(from, to)
      if (extend) return startSel.replaceRange(startSel.main.extend(range.from, range.to))
      if (multiple) return startSel.addRange(range)
      return EditorSelection.create([range])
    },
  }
})
