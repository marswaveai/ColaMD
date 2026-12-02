// 正文右键菜单（#163，规范见 design.md「右键菜单」）。
//
// 这里只决定「这个位置该有哪些项」和「点了之后做什么」；菜单本身由主进程弹出系统原生菜单，
// Mac 和 Windows 是同一份内容。所有动作都是编辑器命令，菜单栏、快捷键和右键菜单走同一条路。
//
// 结构：剪贴板一组固定在最上面，「转换为」「插入」固定在最下面，中间一组跟着右键的位置变：
// 表格、链接、图片、代码块、公式、图表各给自己的操作；有选区时给行内格式。
//
// 每次右键是一次「菜单会话」：记下当时的编辑面、文档、选区和点中的对象。菜单项点下去时，
// 只要其中任何一样变了（又右键了一次、切了标签或模式、文档或选区变了），这次会话的项一律作废，
// 免得拿旧位置改新文档。链接、代码块这类对象按点中的位置找；剪切、格式这类操作按选区做。
// 源码模式用同一份菜单：source-surface.ts 把文本框映射成一个后台 EditorView，交给这里。

import type { LanguageSupport } from '@codemirror/language'
import { EditorSelection, type EditorState, type Text, type TransactionSpec } from '@codemirror/state'
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language'
import { EditorView } from '@codemirror/view'
import { isEditorCommandId, type EditorMenuImage, type EditorMenuItem } from '../../shared/editor-menu'
import {
  blockConversionMenuState, canInsertImage, convertBlocks, editLinkSelection, inlineFormatMenuState, insertBlock, insertImage, linkAt, linkCommandState, unlink,
  type BlockType, type InsertId, type LinkInfo,
} from './block-commands'
import { codeBlockAt, codeLines, codeNodeAt, indentCodeBlock, loadLanguage, planIndentForMenu, type CodeBlockTarget, type IndentPlan } from './code-indent'
import { runFormatCommand, type FormatCommandId } from './format-commands'
import { documentImageUrl, parseImage } from './live-preview'
import { mathRangeAt } from './document-math'
import { canWrite, snapshot, stillCurrent, surfaceOf, type SurfaceSnapshot } from './surfaces'
import { finishTableComposition } from './table-editing'
import { commandTable, tableCommand, tableMenuState, type TableCommandId } from './table-commands'

interface MenuTarget {
  link: LinkInfo | null
  image: (EditorMenuImage & { address: string }) | null
  /**
   * 代码块、公式、图表：右键给「复制里面的内容」。代码块只记位置，点下去时再取正文
   * （大代码块右键时不必先拼一遍全文；会话有效就说明文档没变）。
   */
  copy: { label: 'copyCode' | 'copyLatex' | 'copyDiagramSource'; text?: string; from?: number } | null
  /** 表格：复制表格时要选中的范围 */
  table: { from: number; to: number } | null
  /** 右键时算好的缩进方案，false 表示有语言标注但无法安全缩进。 */
  indent: { block: CodeBlockTarget; support: LanguageSupport; plan: IndentPlan } | false | null
}

interface MenuSession {
  id: number
  view: EditorView
  /** 弹菜单那一刻的编辑面快照（代次、文档、选区）；点下去时要和它一样才执行 */
  snap: SurfaceSnapshot
  target: MenuTarget
}

const SEPARATOR: EditorMenuItem = { separator: true }
const emptyTarget = (): MenuTarget => ({ link: null, image: null, copy: null, table: null, indent: null })

export interface ContextMenuDeps {
  copyText: (text: string) => Promise<boolean>
}

let deps: ContextMenuDeps | null = null
let session: MenuSession | null = null
let lastSessionId = 0

function editableState(state: EditorState): boolean {
  return state.facet(EditorView.editable) && !state.readOnly
}

/**
 * 输入法还在组字时右键：先把组字提交掉再弹菜单。否则命令改了文本之后，
 * 浏览器还拿着那段组字区间，上屏时会把命令的结果盖掉，未上屏的拼音还会留在正文里。
 */
function commitComposition(view: EditorView): void {
  finishTableComposition(view)
  if (!view.composing) return
  view.contentDOM.blur()
  view.focus()
}
let selectionBeforeMenu: EditorSelection | null = null
const isMac = navigator.platform.toUpperCase().includes('MAC')

/** 右键按下：Mac 上 Ctrl+左键也算。 */
export function isSecondaryPress(event: MouseEvent): boolean {
  return event.button === 2 || (event.button === 0 && event.ctrlKey && isMac)
}

export function isMenuKey(event: KeyboardEvent): boolean {
  return event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)
}

/** 右键和键盘（Shift+F10、菜单键）都从这里打开菜单。 */
export function installContextMenu(root: HTMLElement, view: EditorView, dependencies: ContextMenuDeps): void {
  // 没有桌面菜单桥的外壳保留浏览器自带的右键和键盘操作。
  if (!window.electronAPI?.showEditorContextMenu) return
  deps = dependencies
  // 右键按下时浏览器会先移动光标（Mac 上还会选中鼠标下的词），CodeMirror 随后把它读进选区，
  // 公式、图表这类画出来的块就会当场露出源码。光标放在哪由菜单自己决定（placeCaret），
  // 所以拦下按下的默认动作；contextmenu 事件照常会来。
  root.addEventListener('mousedown', (event) => {
    if (!isSecondaryPress(event) || !view.dom.contains(event.target as Node)) return
    event.preventDefault()
    commitComposition(view)
    // Mac 的「右键选词」在 contextmenu 之前发生，拦不住；记下按下前的选区，按它判断落点
    selectionBeforeMenu = view.state.selection
  }, true)
  root.addEventListener('contextmenu', (event) => {
    if (!view.dom.contains(event.target as Node)) return
    event.preventDefault()
    openContextMenu(view, event)
  })
  root.addEventListener('keydown', (event) => {
    if (!isMenuKey(event) || !view.hasFocus) return
    event.preventDefault()
    commitComposition(view)
    openContextMenu(view, null)
  })
}

function openContextMenu(view: EditorView, event: MouseEvent | null): void {
  const target = emptyTarget()
  let hit = view.state.selection.main.head
  let anchor: { x: number; y: number } | undefined
  if (event) {
    const point = { x: event.clientX, y: event.clientY }
    const element = event.target instanceof Element ? event.target : null
    const widget = element?.closest<HTMLElement>('[data-source-from]') ?? null
    if (widget && view.contentDOM.contains(widget)) {
      // 图片、公式、图表是画出来的块：右键不把光标送进去，否则它会当场露出源码
      if (selectionBeforeMenu && !selectionBeforeMenu.eq(view.state.selection)) view.dispatch({ selection: selectionBeforeMenu })
      readWidget(view, widget, element!, point, target)
      if (target.image || target.copy) hit = Number(widget.dataset.sourceFrom)
    } else {
      const pos = view.posAtCoords(point)
      placeCaret(view, pos, selectionBeforeMenu ?? view.state.selection)
      if (pos !== null) hit = pos
    }
  } else {
    const rect = view.coordsAtPos(hit)
    if (rect) anchor = { x: Math.round(rect.left), y: Math.round(rect.bottom) }
  }
  selectionBeforeMenu = null
  if (!view.hasFocus) view.focus()
  void showContextMenu(view, hit, anchor, target)
}

/** 右键落在选区里就保留选区；落在外面就把光标移到点击处，不自动选词（「插入」插到点的地方）。 */
export function placeCaret(view: EditorView, pos: number | null, before: EditorSelection): void {
  const inside = pos !== null && before.ranges.some(range => !range.empty && range.from <= pos && pos <= range.to)
  const next = pos === null || inside ? before : EditorSelection.single(pos)
  if (!view.state.selection.eq(next)) view.dispatch({ selection: next, userEvent: 'select.pointer' })
}

/**
 * 读出点中的对象、弹出菜单。等语言包时文档或选区一变（又右键了一次、外部改写），这次就不弹了。
 * 源码模式也从这里进来（hit 是文本框里点中的位置）。
 */
export async function showContextMenu(view: EditorView, hit: number, anchor?: { x: number; y: number }, target = emptyTarget()): Promise<void> {
  const id = ++lastSessionId
  // 新的一次右键一开始，上一次的会话就作废（哪怕这次还在等语言包）
  session = null
  const snap = snapshot(view)
  if (!target.image && !target.copy) await readTextTarget(view, hit, target)
  if (id !== lastSessionId || !stillCurrent(view, snap)) return
  // 表格是落点的容器。即使点中格内公式或图片，「转换为」也不出现在表格里。
  const table = commandTable(view.state, hit)
  if (table) target.table = { from: table.from, to: table.to }
  session = { id, view, snap, target }
  const image = target.image ? { src: target.image.src, point: target.image.point } : undefined
  void window.electronAPI?.showEditorContextMenu?.(buildMenu(view, target), { session: id, anchor, image })
}

function readWidget(view: EditorView, widget: HTMLElement, hit: Element, point: { x: number; y: number }, target: MenuTarget): void {
  const from = Number(widget.dataset.sourceFrom)
  const to = Number(widget.dataset.sourceTo)
  if (!Number.isFinite(from) || !Number.isFinite(to)) return
  const source = view.state.sliceDoc(from, to)
  if (widget.classList.contains('cm-md-image')) {
    const img = widget.querySelector('img') ?? (hit instanceof HTMLImageElement ? hit : null)
    // 地址取文件里写的那一段，和渲染图片时用的是同一个解析（`<带 空格.png>` 也完整）
    const written = parseImage(source)?.src ?? /src=["']([^"']+)/.exec(source)?.[1] ?? ''
    target.image = { src: img?.src ?? '', address: written.replace(/^<|>$/g, ''), point }
    return
  }
  if (widget.classList.contains('cm-md-mermaid')) {
    const node = codeNodeAt(view.state, from)
    if (node) target.copy = { label: 'copyDiagramSource', from: node.from }
    return
  }
  if (widget.matches('.cm-md-math, .cm-md-math-inline, .cm-md-math-block')) {
    // 按公式的完整源码区间找：`$x$$y$` 第二个公式的起点也是第一个的终点，只按起点找会取到前一个
    const math = mathRangeAt(view.state, from + 1)
    if (math && math.from === from && math.to === to) target.copy = { label: 'copyLatex', text: math.code.trim() }
  }
}

function copiedText(state: EditorState, copy: NonNullable<MenuTarget['copy']>): string {
  if (copy.text !== undefined) return copy.text
  const node = copy.from === undefined ? null : codeNodeAt(state, copy.from)
  return node ? codeLines(state, node).map(line => line.text).join('\n') : ''
}

async function readTextTarget(view: EditorView, hit: number, target: MenuTarget): Promise<void> {
  const state = view.state
  target.link = linkAt(state, hit)
  // 源码模式没有画出来的图：光标落在图片语法上，也给图片项（没有屏幕上的图，所以不能「复制图片」）
  const image = imageAt(state, hit)
  if (image) {
    target.image = image
    return
  }
  // 公式的源码（源码模式，或渲染模式里光标所在、露出源码的那个公式）：给「复制 LaTeX」
  const math = mathAt(state, hit)
  if (math !== null) {
    target.copy = { label: 'copyLatex', text: math }
    return
  }
  const code = codeNodeAt(state, hit)
  if (code) {
    const info = code.getChild('CodeInfo')
    const mermaid = !!info && /^mermaid$/i.test(state.sliceDoc(info.from, info.to).trim())
    target.copy = { label: mermaid ? 'copyDiagramSource' : 'copyCode', from: code.from }
    if (mermaid || !info) return
    target.indent = false
    const block = codeBlockAt(state, hit)
    const support = block && await loadLanguage(block)
    // 等语言包期间文档变了，算出来的方案就对不上了；showContextMenu 会放弃这次
    if (!block || !support || view.state.doc !== state.doc) return
    const plan = planIndentForMenu(view.state, block, support)
    if (plan.supported) target.indent = { block, support, plan }
    return
  }
}

/** 点中位置所在公式的 LaTeX。公式区间和渲染用同一份（document-math.ts）：`$$` 跨空行、`\\(…\\)`、表格格内都一致。 */
function mathAt(state: EditorState, pos: number): string | null {
  const range = mathRangeAt(state, pos)
  return range ? range.code.trim() : null
}

function imageAt(state: EditorState, pos: number): MenuTarget['image'] {
  // 源码模式的后台视图不画东西，语法树不会自己解析到这里：先解析到点中的这一行
  const tree = ensureSyntaxTree(state, state.doc.lineAt(pos).to, 200) ?? syntaxTree(state)
  for (let node: ReturnType<typeof tree.resolveInner> | null = tree.resolveInner(pos, 1); node; node = node.parent) {
    if (node.name !== 'Image') continue
    const written = parseImage(state.sliceDoc(node.from, node.to))?.src
    if (!written) return null
    return { src: documentImageUrl(written), address: written.replace(/^<|>$/g, '') }
  }
  return null
}

function buildMenu(view: EditorView, target: MenuTarget): EditorMenuItem[] {
  const state = view.state
  const editable = state.facet(EditorView.editable) && !state.readOnly
  const hasSelection = state.selection.ranges.some(range => !range.empty)
  const items: EditorMenuItem[] = [
    // 剪贴板项也走会话校验：点下去时编辑面、选区没变才让主进程执行系统的剪切、复制、粘贴
    { id: 'edit:cut', label: 'cut', enabled: editable && hasSelection },
    { id: 'edit:copy', label: 'copy', enabled: hasSelection },
    { id: 'edit:paste', label: 'paste', enabled: editable },
    { id: 'edit:pasteAsPlainText', label: 'pasteAsPlainText', enabled: editable },
  ]
  const middle = contextItems(view, target, editable, hasSelection)
  if (middle.length) items.push(SEPARATOR, ...middle)
  if (!editable) return items
  const tail: EditorMenuItem[] = []
  if (!target.table) tail.push({ label: 'convert', submenu: convertItems(state) })
  tail.push({ label: 'insert', submenu: insertItems(view) })
  items.push(SEPARATOR, ...tail)
  return items
}

function contextItems(view: EditorView, target: MenuTarget, editable: boolean, hasSelection: boolean): EditorMenuItem[] {
  const { image, copy, link, indent } = target
  if (image) {
    return [
      ...(image.src.startsWith('file:') ? [{ id: 'image:reveal', label: 'revealImage' } as EditorMenuItem] : []),
      ...(image.point ? [{ id: 'image:copy', label: 'copyImage' } as EditorMenuItem] : []),
      { id: 'image:copyAddress', label: 'copyImageAddress', enabled: image.address.length > 0 },
    ]
  }
  if (copy) {
    return [
      { id: 'block:copy', label: copy.label },
      ...(indent !== null && editable ? [{ id: 'block:indent', label: 'autoIndent', enabled: !!indent && (indent.plan.changes === null || indent.plan.changes.length > 0) } as EditorMenuItem] : []),
    ]
  }
  // 点中的链接：打开、复制地址、编辑、移除。表格格子里的链接也一样（放在表格项前面）
  const linkItems: EditorMenuItem[] = link ? [
    { id: 'link:open', label: 'openLink' },
    { id: 'link:copy', label: 'copyLinkAddress' },
    ...(editable ? [{ id: 'link:edit', label: 'editLink' }, { id: 'link:unlink', label: 'unlink', enabled: unlink(view.state, link) !== null }] as EditorMenuItem[] : []),
  ] : []
  const table = target.table && editable ? tableMenuState(view.state) : null
  if (table) {
    const t = (id: TableCommandId, extra: Partial<EditorMenuItem> = {}): EditorMenuItem =>
      ({ id: `table:${id}`, label: id, enabled: table.enabled[id], ...extra })
    const inCell = hasSelection && table.selectedRows === 1 && table.selectedColumns === 1
    return [
      ...(linkItems.length ? [...linkItems, SEPARATOR] : []),
      ...(inCell ? [...formatItems(view), SEPARATOR] : []),
      t('rowAbove'), t('rowBelow'), t('columnLeft'), t('columnRight'),
      SEPARATOR,
      { label: 'align', submenu: [
        t('alignLeft', { checked: table.align === 'left' }),
        t('alignCenter', { checked: table.align === 'center' }),
        t('alignRight', { checked: table.align === 'right' }),
      ] },
      { label: 'move', submenu: [t('moveRowUp'), t('moveRowDown'), t('moveColumnLeft'), t('moveColumnRight')] },
      { id: 'table:copy', label: 'copyTable' },
      t('formatSource'),
      SEPARATOR,
      t('deleteRows', { count: table.selectedRows }),
      t('deleteColumns', { count: table.selectedColumns }),
      t('deleteTable'),
    ]
  }
  const items: EditorMenuItem[] = [...linkItems]
  if (hasSelection && editable) {
    if (items.length) items.push(SEPARATOR)
    items.push(...formatItems(view))
  }
  return items
}

function formatItems(view: EditorView): EditorMenuItem[] {
  // 勾选、置灰和执行用同一个判断（block-commands）：做不了的置灰
  const link = linkCommandState(view.state)
  const items = inlineFormatMenuState(view.state).map(({ id, checked, enabled }): EditorMenuItem =>
    ({ id: `format:${id}`, label: id, checked, enabled }))
  return [...items, { id: 'format:link', label: 'link', checked: link.checked, enabled: link.enabled }]
}

function convertItems(state: EditorState): EditorMenuItem[] {
  const { current, enabled } = blockConversionMenuState(state)
  const item = (type: BlockType): EditorMenuItem => ({
    id: `convert:${type}`, label: type, checked: current === type, enabled: enabled(type),
  })
  return [
    item('paragraph'), item('h1'), item('h2'), item('h3'), item('h4'), item('h5'), item('h6'),
    SEPARATOR,
    item('quote'), item('bulletList'), item('orderedList'), item('taskList'),
    SEPARATOR,
    item('codeBlock'),
  ]
}

/** 插不进去的项置灰：和执行时用同一个判断（block-commands 的 insertionLines）。 */
function insertItems(view: EditorView): EditorMenuItem[] {
  const state = view.state
  const item = (id: InsertId): EditorMenuItem => ({ id: `insert:${id}`, label: id, enabled: insertBlock(state, id) !== null })
  return [
    item('table'), item('codeBlock'), item('mathBlock'), item('mermaid'),
    SEPARATOR,
    item('hr'), item('footnote'),
    { id: 'insert:image', label: 'image', enabled: canInsertImage(state) },
  ]
}

/** 右键菜单的项点下去了：只认当前这次菜单会话，且编辑面、文档、选区都没变过。 */
export function runContextMenuCommand(id: string, sessionId: number): void {
  const current = session
  if (!current || current.id !== sessionId || !isEditorCommandId(id)) return
  if (!stillCurrent(current.view, current.snap)) return
  runCommand(current.view, id, current.target, current.id)
}

/** 菜单栏送来的命令（没有右键会话，只做不依赖点中对象的那些），作用在调用方给的可见编辑面上。 */
export function runEditorCommand(view: EditorView, id: string): void {
  if (isEditorCommandId(id)) runCommand(view, id, emptyTarget(), null)
}

function runCommand(view: EditorView, id: string, target: MenuTarget, sessionId: number | null): void {
  const [group, name] = id.split(':')
  const state = view.state
  // 事务的类型由命令自己定（比如块转换特意不标 input，免得触发列表重排），这里不替它补。
  // 可不可编辑按真正写入那一刻算（选图回来时文本框可能已经只读）。
  const apply = (spec: TransactionSpec | null) => {
    if (spec && editableState(view.state)) view.dispatch({ scrollIntoView: true, ...spec })
    view.focus()
  }
  switch (group) {
    case 'edit':
      if (sessionId !== null && session?.id === sessionId) runClipboardItem(view, name as ClipboardAction, sessionId, session.snap)
      return
    case 'convert':
      apply(convertBlocks(state, name as BlockType))
      return
    case 'insert':
      if (name === 'image') {
        if (!editableState(state) || !canInsertImage(state)) return
        const snap = snapshot(view)
        // 选图期间切了标签、模式，文档或光标变了，就不插：那张图是给当初那个位置选的
        void window.electronAPI?.pickImage?.().then(src => {
          if (src && sameSession(sessionId) && canWrite(view, snap)) apply(insertImage(view.state, src))
        })
      } else {
        apply(insertBlock(state, name as InsertId))
      }
      return
    case 'format':
      view.focus()
      runFormatCommand(view, name as FormatCommandId, () => sameSession(sessionId))
      return
    case 'table':
      if (name === 'copy') copyTable(view, target)
      else apply(tableCommand(state, name as TableCommandId))
      return
    case 'link':
      runLinkCommand(view, name, target, apply)
      return
    case 'image':
      if (name === 'copyAddress' && target.image) void deps?.copyText(target.image.address)
      else if ((name === 'reveal' || name === 'copy') && target.image && sessionId !== null) void window.electronAPI?.editorImageAction?.(name, sessionId)
      return
    case 'block':
      if (name === 'copy' && target.copy) {
        void deps?.copyText(copiedText(state, target.copy))
      } else if (name === 'indent' && target.indent) {
        const { block, support, plan } = target.indent
        apply(indentCodeBlock(state, block, support, plan))
      }
      return
  }
}

type ClipboardAction = 'cut' | 'copy' | 'paste' | 'pasteAsPlainText'

/**
 * 剪切、复制、粘贴在持有快照的这个编辑面上完成，校验和落笔之间不隔进程往返：
 * - 复制、剪切：焦点放回编辑面、再确认一次没变，立刻同步执行系统命令。编辑器自己挂在 copy / cut 事件上的
 *   逻辑（复制成 Markdown 与 HTML）照常起作用。
 * - 粘贴：剪贴板要从主进程读，读回来再按快照校验；通过了就把内容作为一次粘贴事件交给编辑面，
 *   粘贴时的 HTML 转换照常起作用。没人处理（源码模式的文本框）就按纯文本插入。
 * 不让主进程对「当前焦点」执行原生命令：那一刻焦点可能已经在别的标签或别的模式上。
 */
function runClipboardItem(view: EditorView, action: ClipboardAction, sessionId: number, snap: SurfaceSnapshot): void {
  if (action === 'copy' || action === 'cut') {
    focusSurface(view)
    if (stillCurrent(view, snap)) document.execCommand(action)
    return
  }
  void window.electronAPI?.readEditorClipboard?.(sessionId).then(data => {
    // 读剪贴板期间又开过一次菜单（哪怕文档、选区都没变），这次点击就作废了
    if (!data || !sameSession(sessionId) || !canWrite(view, snap)) return
    const payload = action === 'pasteAsPlainText' ? { text: data.text, html: '' } : data
    // 没有能插入的内容就什么都不做：空的粘贴事件会被当成「用空字符串替换选区」
    if (!payload.text && !payload.html) return
    focusSurface(view)
    if (canWrite(view, snap)) pasteInto(view, payload)
  })
}

/** 来自右键菜单的命令（sessionId 非空）要求那次菜单还是当前的菜单；菜单栏的命令没有会话。 */
function sameSession(sessionId: number | null): boolean {
  return sessionId === null || session?.id === sessionId
}

function pasteInto(view: EditorView, data: { text: string; html: string }): void {
  const element = surfaceOf(view)?.element() ?? view.contentDOM
  const transfer = new DataTransfer()
  transfer.setData('text/plain', data.text)
  if (data.html) transfer.setData('text/html', data.html)
  const target = element.contains(document.activeElement) ? document.activeElement! : element
  const event = new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true })
  if (!target.dispatchEvent(event) || !data.text) return
  // 没有处理器接手（文本框）：按纯文本插入，走编辑面自己的输入路径（撤销、脏标记都照常）
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) {
    document.execCommand('insertText', false, data.text)
  } else {
    view.dispatch(view.state.replaceSelection(data.text), { userEvent: 'input.paste', scrollIntoView: true })
  }
}

function focusSurface(view: EditorView): void {
  const surface = surfaceOf(view)
  if (surface) surface.focus()
  else view.focus()
}

function runLinkCommand(view: EditorView, name: string, target: MenuTarget, apply: (spec: TransactionSpec | null) => void): void {
  const link = target.link
  if (!link) return
  if (name === 'open') {
    if (link.url.startsWith('#')) surfaceOf(view)?.jumpToHeading(link.url.slice(1))
    else window.electronAPI?.openExternal?.(link.url)
  } else if (name === 'copy') {
    void deps?.copyText(link.url)
  } else if (name === 'edit') {
    apply(editLinkSelection(link))
  } else if (name === 'unlink') {
    apply(unlink(view.state, link))
  }
}

/**
 * 复制表格：选中整张表，走正常的复制，剪贴板里同时有 Markdown 原文和 HTML 表格
 * （见 editor.ts 的 setupRichCopy），粘到 Word、飞书里是真表格。复制完把选区放回去。
 * 源码模式下选区会同步到文本框，复制出来的是 Markdown 原文。
 */
function copyTable(view: EditorView, target: MenuTarget): void {
  const range = target.table
  if (!range) return
  const before = view.state.selection
  view.dispatch({ selection: { anchor: range.from, head: range.to } })
  document.execCommand('copy')
  view.dispatch({ selection: before })
  view.focus()
}
