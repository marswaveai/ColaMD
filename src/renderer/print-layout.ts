// 导出布局：让编辑器把**整篇**渲染出来，并把窗口暂时摆成一张连续的纸。
//
// 为什么必须做这件事：CodeMirror 只为视口内的行建 DOM。一篇长文档在屏幕上真正存在的
// 只有十几行元素，其余靠占位元素撑高；滚动到哪，渲染到哪。而导出拿到的是这个 DOM：
//
//   · 打印时 Chromium 重排页面**不执行脚本**，CodeMirror 没有机会补渲染；
//   · 图片导出与 HTML 导出取的是 `.cm-content` 的 innerHTML，同样只有当前视口那一屏。
//
// 结果是长文档导出只有开头一段（2026-09-26 报的「长文档只渲染了前面」，实测 166 行的
// 文档在打印媒体下 DOM 里只有 17 行）。所以导出前先把整篇渲染出来，再打印或取快照。
//
// 怎么让它渲染整篇：CodeMirror 自己有一个「正在打印」的开关，打开时视口就是整篇
// （`ViewState.printing` → `fullPixelRange`，见 @codemirror/view 的 measure）。
// 它没有公开 API：CM6 只在收到打印媒体查询变化时自己打开，而 printToPDF 的媒体切换是
// 异步的，等不到。所以这里直接开，导出结束再还原。渲染或语法解析仍未完成时，不导出残缺正文。

import { forceParsing, syntaxTree } from '@codemirror/language'
import { getEditorScroller, getEditorView } from './editor/editor'
import { decorationsRefreshEffect } from './editor/live-preview'

const STYLE_ID = 'colamd-paper-layout'
/** 纸上的标记类。与 `exporting` 分开：那个管「藏起光标与属性区」，这个管「摊平」。 */
const PAPER_CLASS = 'paper'
/** 等 CodeMirror 补渲染的上限。实测 4800 行不到一秒，这里留足余量。 */
const RENDER_TIMEOUT_MS = 5000

let styleEl: HTMLStyleElement | null = null
let savedScrollTop = 0
let savedScrollLeft = 0
let copyRenders = 0

// 选择器带上 `body.paper`：CodeMirror 的 baseTheme 是运行时注入到 <head> 末尾的，
// 同为单类时它永远排在后面；加高优先级才盖得住。
const PAPER_RULES = `
body.${PAPER_CLASS} #editor { height: auto !important; overflow: visible !important; }
body.${PAPER_CLASS} #editor .cm-editor { display: block !important; height: auto !important; }
body.${PAPER_CLASS} #editor .cm-scroller { display: block !important; height: auto !important; overflow: visible !important; }
`

/** CodeMirror 内部那个「视口不受限」的开关。 */
type PrintableViewState = { printing?: boolean; lineGaps?: readonly unknown[] }

// 隐藏窗口可能暂停动画帧，超时必须仍然能结束等待。
function nextFrame(deadline: number): Promise<void> {
  return new Promise((resolve) => {
    const frame = requestAnimationFrame(() => {
      clearTimeout(timer)
      resolve()
    })
    const timer = setTimeout(() => {
      cancelAnimationFrame(frame)
      resolve()
    }, Math.max(0, deadline - performance.now()))
  })
}

function printableViewState(view: NonNullable<ReturnType<typeof getEditorView>>): PrintableViewState | undefined {
  return (view as unknown as { viewState?: PrintableViewState }).viewState
}

function fullyRendered(): boolean {
  const view = getEditorView()
  if (!view) return false
  // visibleRanges deliberately skips long replacement decorations such as a
  // frontmatter block or a table, even when the whole viewport is rendered.
  return view.viewport.from === 0 && view.viewport.to === view.state.doc.length
    && !printableViewState(view)?.lineGaps?.length
    && !view.contentDOM.querySelector(':scope > .cm-gap')
    && syntaxTree(view.state).length >= view.state.doc.length
}

/** 打开/关闭「渲染整篇」。返回 false 表示拿不到内部开关。 */
function setFullRender(on: boolean): boolean {
  const view = getEditorView()
  if (!view) return false
  const viewState = printableViewState(view)
  if (!viewState || typeof viewState.printing !== 'boolean') return false
  viewState.printing = on
  view.requestMeasure()
  return true
}

async function waitForFullRender(isCurrent: () => boolean, waitForDiagrams = false): Promise<boolean> {
  const view = getEditorView()
  if (!view || !setFullRender(true)) return false
  const doc = view.state.doc
  let needsRefresh = syntaxTree(view.state).length < doc.length
  const deadline = performance.now() + RENDER_TIMEOUT_MS
  while (isCurrent() && view.state.doc === doc && performance.now() < deadline) {
    if (needsRefresh && !view.composing && forceParsing(view, doc.length, 20)) {
      // The parser can publish a complete tree before the viewport plugin's
      // deferred decoration update runs. Make that update before sampling DOM.
      view.dispatch({ effects: decorationsRefreshEffect.of(null) })
      needsRefresh = false
    }
    await nextFrame(deadline)
    if (performance.now() < deadline && isCurrent() && view.state.doc === doc && !needsRefresh && fullyRendered()
        && (!waitForDiagrams || !view.contentDOM.querySelector('.cm-md-mermaid-pending'))) return true
  }
  return false
}

/** 富文本复制也临时需要全文。它结束时不能关掉正在导出的全文视口。 */
export async function renderWholeDocument(): Promise<boolean> {
  copyRenders += 1
  return waitForFullRender(() => true)
}

export function restoreViewport(): void {
  copyRenders = Math.max(0, copyRenders - 1)
  if (copyRenders === 0 && !styleEl) setFullRender(false)
}

/**
 * 摊平成纸并渲染整篇。主进程在打印前 await 它。
 *
 * 摊平是为了分页：CM6 的编辑器与滚动容器是 flex 加固定高度，强制分页在它们里面不生效。
 * 渲染整篇是为了内容：不这么做，纸上只有当前视口那一屏。
 */
export async function enterPaperLayout(isCurrent: () => boolean): Promise<boolean> {
  if (styleEl) return false
  if (!getEditorView()) return false
  const scroller = getEditorScroller()
  savedScrollTop = scroller?.scrollTop ?? 0
  savedScrollLeft = scroller?.scrollLeft ?? 0
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = PAPER_RULES
  document.head.appendChild(style)
  document.body.classList.add(PAPER_CLASS)
  styleEl = style
  return waitForFullRender(isCurrent, true)
}

/** 收起纸，回到屏幕布局与原来的滚动位置。 */
export function exitPaperLayout(): void {
  if (!styleEl) return
  styleEl.remove()
  styleEl = null
  if (copyRenders === 0) setFullRender(false)
  document.body.classList.remove(PAPER_CLASS)
  const scroller = getEditorScroller()
  if (scroller) scroller.scrollTo({ top: savedScrollTop, left: savedScrollLeft, behavior: 'instant' })
}
