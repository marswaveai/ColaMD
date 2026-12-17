// 粘贴多行文字时，后面几行留在插入点所在的列表、引用和代码块里。
//
// 默认粘贴把文字原样插进去，只有第一行接在插入点后面，其余各行从行首开始：列表里的
// 代码块被提前截断，引用和列表项被拆成两半。这里按插入点那一行的续行写法给后面各行补上
// 容器前缀（引用的 `>`、列表正文的缩进），和在那里回车续写得到的一样，粘进来的内容
// 原来是什么块还是什么块。

import { EditorView } from '@codemirror/view'
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language'
import { EditorState, Prec } from '@codemirror/state'
import { isolateHistory } from '@codemirror/commands'
import type { SyntaxNode, Tree } from '@lezer/common'
import { bodyStart, continuationPrefix } from './copy-markdown'
import { parseListLine } from './list-model'
import { htmlToMarkdown } from './html-to-markdown'

/** ColaMD 自己复制出去的 HTML 带这个标记；粘回来时用同一次复制里的 Markdown 原文，不走有损的往返。 */
export const COPY_MARKER = '<meta name="generator" content="ColaMD">'

const CONTAINERS = /^(Blockquote|ListItem)$/

interface PasteEdit {
  from: number
  to: number
  insert: string
}

/** 插入点所在的引用和列表项（由外到内），以及最内层的代码块和表格。 */
function contextAt(tree: Tree, pos: number, side: -1 | 1) {
  const containers: SyntaxNode[] = []
  let code: SyntaxNode | null = null
  let table = false
  for (let node: SyntaxNode | null = tree.resolveInner(pos, side); node; node = node.parent) {
    if (CONTAINERS.test(node.name)) containers.unshift(node)
    else if (!code && (node.name === 'FencedCode' || node.name === 'CodeBlock')) code = node
    else if (node.name === 'Table') table = true
  }
  return { containers, code, table }
}

/** 空行只留容器标记本身，不留行尾空白。 */
function joinLines(lines: string[], prefix: string): string {
  return lines.map((line, index) => index === 0 ? line : (line === '' ? prefix.trimEnd() : prefix + line)).join('\n')
}

/** 去掉各行共同的行首缩进，粘进来的列表按插入点的层级重新起算。 */
function dedent(lines: string[]): string[] {
  const indents = lines.filter(line => line.trim() !== '').map(line => /^[ \t]*/.exec(line)![0].length)
  const common = Math.min(...indents)
  return common > 0 && Number.isFinite(common) ? lines.map(line => line.slice(Math.min(common, /^[ \t]*/.exec(line)![0].length))) : lines
}

export function containerPasteEdit(state: EditorState, text: string): PasteEdit | null {
  const { from, to } = state.selection.main
  const line = state.doc.lineAt(from)
  const tree = ensureSyntaxTree(state, line.to, 50) ?? syntaxTree(state)
  const { containers, code, table } = contextAt(tree, from, from > line.from ? -1 : 1)
  if (table) return null
  let lines = text.replace(/\r\n?/g, '\n').split('\n')

  // 代码块：后面各行补容器前缀，代码自己的缩进原样保留。
  if (code) {
    if (code.parent?.name === 'Document' || lines.length < 2) return null
    const open = state.doc.lineAt(code.from)
    let prefix = continuationPrefix(state, tree, open.from, code.from)
    if (code.name === 'CodeBlock') prefix += '    '
    return { from, to, insert: joinLines(lines, prefix) }
  }
  if (containers.length === 0) return null

  const body = bodyStart(state, tree, line.from, containers)
  if (from < body) return null
  const item = containers.at(-1)!
  const mark = item.name === 'ListItem' ? item.getChild('ListMark') : null

  // 在列表项里粘一段列表，粘进来的是与这一项同级的项：
  // 空项由它们接替；在有字的项末尾粘贴，和先回车再粘贴一样，接在这一项后面。
  if (mark && mark.from >= line.from && to <= line.to) {
    const pasted = dedent(lines)
    if (parseListLine(pasted[0])) {
      const prefix = continuationPrefix(state, tree, line.from, mark.from)
      if (state.sliceDoc(body, line.to).trim() === '') return { from: mark.from, to: line.to, insert: joinLines(pasted, prefix) }
      if (from === line.to) return { from, to, insert: '\n' + prefix + joinLines(pasted, prefix) }
    }
  }
  if (lines.length < 2) return null
  return { from, to, insert: joinLines(lines, continuationPrefix(state, tree, line.from, body)) }
}

/** 富文本处复制来的 HTML 换成的 Markdown；代码块里、ColaMD 自己复制的、没有格式的都不换。 */
function pastedMarkdown(state: EditorState, html: string): string | null {
  if (!html || html.includes(COPY_MARKER)) return null
  const tree = ensureSyntaxTree(state, state.doc.lineAt(state.selection.main.from).to, 50) ?? syntaxTree(state)
  const { code, table } = contextAt(tree, state.selection.main.from, -1)
  if (code || table) return null
  return htmlToMarkdown(html)
}

const containerPasteHandler = EditorView.domEventHandlers({
  paste(event, view) {
    if (view.state.readOnly || !view.state.facet(EditorView.editable) || view.state.selection.ranges.length > 1) return false
    const markdown = pastedMarkdown(view.state, event.clipboardData?.getData('text/html') ?? '')
    let text = markdown ?? event.clipboardData?.getData('text/plain')
    if (!text) return false
    if (markdown === null) for (const filter of view.state.facet(EditorView.clipboardInputFilter)) text = filter(text, view.state)
    const { from, to } = view.state.selection.main
    const edit = containerPasteEdit(view.state, text) ?? (markdown === null ? null : { from, to, insert: text })
    if (!edit) return false
    event.preventDefault()
    view.dispatch({
      changes: edit,
      selection: { anchor: edit.from + edit.insert.length },
      scrollIntoView: true,
      userEvent: 'input.paste',
    })
    return true
  },
})

/**
 * 粘贴是单独的一步撤销，不和紧接着的打字合并（CodeMirror 默认按时间把相邻输入并成一步）。
 * 所有粘贴路径都标 input.paste：快捷键、右键菜单、表格格子、这里的容器粘贴，在这一处统一。
 */
const pasteUndoStep = EditorState.transactionExtender.of(tr =>
  tr.isUserEvent('input.paste') && tr.annotation(isolateHistory) === undefined ? { annotations: isolateHistory.of('full') } : null)

/**
 * 前面的处理器都没接手（HTML 没转换成 Markdown，比如在代码块里；剪贴板只有图片）时，
 * CodeMirror 自带的粘贴会取 text/plain 或 text/uri-list，取不到就用空字符串替换选区——把选中的字删掉。
 * 没有可插入的文字就什么都不做。Prec.lowest 仍在 CodeMirror 自带处理之前（自带处理排在所有扩展之后）。
 */
const emptyPasteGuard = Prec.lowest(EditorView.domEventHandlers({
  paste(event) {
    const data = event.clipboardData
    if (!data || data.getData('text/plain') || data.getData('text/uri-list')) return false
    event.preventDefault()
    return true
  },
}))

export const containerPaste = [containerPasteHandler, pasteUndoStep, emptyPasteGuard]
