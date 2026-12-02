// 编辑面与「等一会儿再改」的提交规则（#163）。
//
// 编辑面是用户正在看、正在改的那个东西：渲染模式下的 CodeMirror，或源码模式的文本框
// （source-surface.ts 用一个后台 EditorView 映射它）。外壳登记每个编辑面：现在是不是看得见、
// 怎么把真实内容同步到视图上、怎么跳到文内标题。
//
// 有些命令要等一会儿才落笔：右键菜单弹出后等用户点、选图等对话框返回、「链接」等剪贴板读回来。
// 等的期间用户可能切了标签、切了模式、改了文档或挪了光标。规则只有一条：开始时记快照，
// 落笔前先把编辑面同步到真实状态，代次、可见、文档、选区都和快照一样才写，否则放弃。

import type { EditorSelection, Text } from '@codemirror/state'
import { EditorView } from '@codemirror/view'

export interface EditorSurface {
  visible(): boolean
  sync(): void
  /** 把键盘焦点给它（源码模式是文本框，不是后台视图） */
  focus(): void
  /** 剪切、复制、粘贴事件落在哪个元素上（CodeMirror 的内容区，或源码模式的文本框） */
  element(): HTMLElement
  jumpToHeading(fragment: string): void
}

export interface SurfaceSnapshot {
  generation: number
  doc: Text
  selection: EditorSelection
}

const surfaces = new WeakMap<EditorView, EditorSurface>()
/** 切标签、切模式、整篇替换时加一：之前记下的快照一起作废 */
let generation = 0

export function registerSurface(view: EditorView, surface: EditorSurface): void {
  surfaces.set(view, surface)
}

export function surfaceOf(view: EditorView): EditorSurface | undefined {
  return surfaces.get(view)
}

/** 切标签、切源码模式、整篇替换时调用。 */
export function invalidateContextMenu(): void {
  generation++
}

/** 记下这个编辑面现在的样子（源码模式先从文本框同步）。 */
export function snapshot(view: EditorView): SurfaceSnapshot {
  surfaces.get(view)?.sync()
  return { generation, doc: view.state.doc, selection: view.state.selection }
}

/** 落笔前调用：编辑面还看得见，同步之后代次、文档、选区都和快照一样。 */
export function stillCurrent(view: EditorView, snap: SurfaceSnapshot): boolean {
  if (snap.generation !== generation) return false
  const surface = surfaces.get(view)
  if (surface) {
    if (!surface.visible()) return false
    surface.sync()
  }
  return view.state.doc === snap.doc && view.state.selection.eq(snap.selection)
}

/**
 * 等完之后要改文档的命令（粘贴、选图、链接）落笔前调用：除了 stillCurrent，此刻还得能编辑
 * （等的期间文档可能变成只读）。只读状态不在快照的文档和选区里，要单独查。
 */
export function canWrite(view: EditorView, snap: SurfaceSnapshot): boolean {
  return stillCurrent(view, snap) && view.state.facet(EditorView.editable) && !view.state.readOnly
}
