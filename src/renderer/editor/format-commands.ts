// 文本层面的格式命令：加粗、斜体、行内代码、删除线、链接、列表。
//
// 这里是「文本优先」架构最能体现差别的地方。旧实现在操作文档树里的 mark：
// 给一段文字加上 bold 标记，至于文件里该写 `**` 还是 `__`，由序列化器事后决定。
// 新实现直接在缓冲区里改字符：加粗就是在这段文字两端插入 `**`。
//
// 好处是可预测、可撤销，而且**只动用户选中的那段字节**，其余部分不受影响。

import type { EditorView } from '@codemirror/view'
import { canWrite, snapshot } from './surfaces'
import { canFormatInline, convertBlocks, selectedLink, toggleInlineFormat, unlink, wrapLinkSpec } from './block-commands'

export type FormatCommandId =
  | 'bold'
  | 'italic'
  | 'inlineCode'
  | 'strikethrough'
  | 'link'
  | 'bulletList'
  | 'orderedList'

/** 给选区包一条链接。URL 由调用方从主进程剪贴板取到后传入；包不了（见 wrapLinkSpec）就不动。 */
export function wrapLink(view: EditorView, url: string): void {
  const spec = wrapLinkSpec(view.state, url)
  if (!spec) return
  view.dispatch(spec)
  view.focus()
}

/**
 * 执行一条格式命令。焦点由入口检查（菜单栏命令只作用于有焦点的可见编辑面）：
 * 源码模式的命令跑在不挂到页面上的后台视图上，它永远没有焦点。
 * stillValid：要等一会儿的命令（「链接」读剪贴板）落笔前再问一次调用方，右键菜单用它确认还是同一次菜单。
 */
export function runFormatCommand(view: EditorView, id: FormatCommandId, stillValid: () => boolean = () => true): void {
  if (view.state.readOnly) return
  if (id === 'link') {
    // 先认已有链接（选区落在链接里，哪怕在网址那段）：这时「链接」是移除它；新建才要求选区能包成链接
    const existing = selectedLink(view.state)
    if (existing) {
      const spec = unlink(view.state, existing)
      if (spec) view.dispatch(spec)
      view.focus()
      return
    }
    const { from, to } = view.state.selection.main
    if (from === to || !canFormatInline(view.state)) return
    // 先按空网址判断能不能包（切进结构、嵌套链接、拆开表格格线就不包），免得等完剪贴板才发现
    if (!wrapLinkSpec(view.state, '')) return
    // 读剪贴板要等一会儿：回来时编辑面（源码模式是文本框）还得是原来那样才写（见 surfaces.ts）
    const snap = snapshot(view)
    // 网页版等外壳可能没有桥：读不到剪贴板就当里面没有链接。
    void (window.electronAPI?.readClipboardText?.() ?? Promise.resolve('')).then((text) => {
      const url = text.trim()
      if (stillValid() && canWrite(view, snap)) wrapLink(view, /^(?:https?:\/\/|mailto:)\S+$/i.test(url) ? url : '')
    })
    return
  }
  const spec = id === 'bulletList' || id === 'orderedList'
    ? convertBlocks(view.state, id)
    : toggleInlineFormat(view.state, id)
  if (spec) {
    view.dispatch(spec)
    view.focus()
  }
}
