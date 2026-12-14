// Live preview 装饰层：把 markdown 源码画成所见即所得的样子。
//
// 硬规矩（见 docs/editor-architecture.md）：**装饰不许修改文档。**
// 这里只做两件事：
//   1. 给语法加样式（Decoration.mark / Decoration.line）——标记字符照旧在，只是被画得轻一些。
//   2. 把光标不在其内的标记字符藏起来（Decoration.replace）——只是「看不见」，
//      文本还在，保存时一个字节都不变。
//
// 「藏起来」的判据是光标位置：光标进入某个区间时，标记字符显形，用户可以就地编辑。
// Obsidian 的 Live Preview 就是这个行为。
//
// 一个反复出现的形状：**渲染失败宁可退回源码，绝不吞掉用户的字。**
// 公式渲不出来就显示 `$...$`，mermaid 画不出来就显示代码块。文件永远是安全的，
// 装饰层再错也只是难看。
//
// 装饰装在 StateField 里、用 `provide` 暴露，**不能用 `EditorView.decorations.compute()`**。
// 原因不是风格问题：CodeMirror 把「函数式提供的装饰」标记为动态，而动态装饰
// **不许跨行替换**，命中就抛 `RangeError: Decorations that replace line breaks may not
// be specified via plugins`（node_modules/@codemirror/view/dist/index.cjs:2780）。
// 块公式、属性区、mermaid 都是跨行替换，用 compute 提供会让整层装饰更新中途抛错，
// 表现为「整个界面错乱」。StateField + provide 提供的是装饰集本身，不是函数，
// 跨行替换与块级 widget 才被允许。

import { relocateCursor } from './vertical-cursor'
import { Decoration, Direction, EditorView, keymap, ViewPlugin, WidgetType, type DecorationSet, type Rect, type ViewUpdate } from '@codemirror/view'
import { EditorSelection, EditorState, MapMode, Prec, RangeSet, RangeSetBuilder, Transaction, StateEffect, StateField, type Extension, type Line, type SelectionRange } from '@codemirror/state'
import { forceParsing, syntaxTree } from '@codemirror/language'
import type { SyntaxNode, SyntaxNodeRef } from '@lezer/common'
import katex from 'katex'
import { scanMath, excludedRanges, frontmatterRange, type Excluded, type MathRange } from './math-scan'
import { inlineMathClickOffset } from './inline-math-click'
import { QUOTE_PREFIX_RE, countQuotes, expandIndent, containerIndentLength, isEmptyListCode, parseListLine, structuralPrefixLength } from './list-model'
import { renderMermaid, attachDiagramZoom, detachDiagramZoom, isDiagramZoomed } from './mermaid-bridge'
import { mermaidFenceBody } from './mermaid-fence'
import { sanitizeHTML, cleanStyle } from './html-sanitize'
import { footnoteNumbers, FOOTNOTE_REF_RE } from './footnotes'
import { isChinese } from '../ui-language'
import { unescapeTablePipes } from '../../shared/markdown-tables'

/** 给区间加样式类，不隐藏任何字符。 */
const MARK = Decoration.mark.bind(Decoration)
/**
 * 块级元素用行装饰。
 *
 * 为什么不能用 `MARK`：`Decoration.mark` 只包住它范围内的文字，一个跨多行的区间
 * 会被拆成好几段文字盒子，而 CM6 里真正撑满正文宽度的是 `.cm-line`。
 * 用 mark 包表格，表格宽度就由文字长度决定（实测被压到 90px，应为 880px）。
 */
const BLOCK = (className: string) => Decoration.line({ class: className })
/** 把一个跳行区间展开成逐行的行装饰。 */
function pushBlockLines(
  state: EditorState,
  from: number,
  to: number,
  className: string,
  ranges: DecorationRange[],
): void {
  const first = state.doc.lineAt(from).number
  const last = state.doc.lineAt(to).number
  for (let n = first; n <= last; n++) {
    const lineFrom = state.doc.line(n).from
    ranges.push({ from: lineFrom, to: lineFrom, deco: BLOCK(className) })
  }
}
/**
 * 列表首行的复制信息独立添加，与整项的逐行样式合并。
 *
 * 有序与否只放在 `data-list-number` 上，不挂 `cm-md-li-ordered`：那个类管缩进，
 * 有序待办项故意不挂它（见 pushListItemLines），复制却仍要知道它是有序列表。
 */
function pushListItemStart(state: EditorState, mark: SyntaxNode, node: SyntaxNode, ranges: DecorationRange[]): void {
  const number = node.parent?.name === 'OrderedList' ? Number.parseInt(state.doc.sliceString(mark.from, mark.to), 10) : NaN
  const from = state.doc.lineAt(node.from).from
  ranges.push({ from, to: from, deco: Decoration.line({
    class: 'cm-md-li-start',
    attributes: Number.isFinite(number) ? { 'data-list-number': String(number) } : undefined,
  }) })
}
/**
 * 列表项：只给它**自己那一行**加类，不给它子列表里的行加。
 *
 * 一个 ListItem 的区间包含它下面的子列表，按区间铺类的话，嵌套项那一行会同时拿到
 * 外层和内层的类（实测一行上同时挂着 `cm-md-li-0` 和 `cm-md-li-1`），缩进只是靠 CSS
 * 里规则的前后顺序才侥幸对。所以每一行都要问一次语法树：包住这一行的**最内层**
 * ListItem 是不是我自己。
 */
function hasListSpace(state: EditorState, markTo: number): boolean {
  const ch = markTo < state.doc.length ? state.doc.sliceString(markTo, markTo + 1) : ''
  // 只有标记后紧跟普通空格才触发列表格式；按 Tab 产生的 `\t` 不触发列表渲染
  return ch === ' '
}

/** 有序列表序号位数对应的挂起宽度类：1 位数走默认，2/3/4+ 位数逐档放宽，确保折行严格对齐正文首字。 */
function orderedDigitClass(digits: number): string {
  if (digits >= 4) return 'cm-md-li-d4'
  if (digits === 3) return 'cm-md-li-d3'
  if (digits === 2) return 'cm-md-li-d2'
  return ''
}

function listClasses(state: EditorState, node: SyntaxNode, selfMark: SyntaxNode) {
  const afterMark = state.doc.sliceString(selfMark.to, Math.min(selfMark.to + 4, state.doc.length))
  const isTask = /^ +\[[ xX]\]/.test(afterMark)
  // 有序待办项的序号会被 ListMark 隐藏，只留复选框，不挂 cm-md-li-ordered 以免折行偏右
  const isOrdered = node.parent?.name === 'OrderedList' && !isTask
  const digitClass = isOrdered
    ? orderedDigitClass(state.doc.sliceString(selfMark.from, selfMark.to).replace(/[.)]$/, '').length)
    : ''
  const baseClass = `cm-md-li cm-md-li-${Math.min(listDepth(node), 6)}`
  const kind = isTask ? 'task' : isOrdered ? 'ordered' : 'unordered'
  const line = (suffix: string) => [baseClass, `cm-md-li-${kind}${suffix}`, digitClass].filter(Boolean).join(' ')
  return { baseClass, startClass: line(''), continuationClass: line(isTask ? '' : '-cont') }
}

// 把分隔空格放在标记槽右端。空项末尾没有正文，光标坐标取自这个空格的右缘。
function pushOrderedMarker(ranges: DecorationRange[], from: number, end: number, to: number): void {
  ranges.push({ from, to, deco: MARK({ class: 'cm-md-listmark cm-md-li-marker', linePrefix: true }) })
  if (end < to) ranges.push({ from: end, to, deco: MARK({ class: 'cm-md-li-space' }) })
}

function pushListItemLines(state: EditorState, node: SyntaxNode, ranges: DecorationRange[]): void {
  const selfMark = node.getChild('ListMark')
  // 孤立一个 `-` 或 `1.`（后面还没敲空格）不算成型的列表项，等空格落下再缩进。
  if (!selfMark || !hasListSpace(state, selfMark.to)) return
  pushListItemStart(state, selfMark, node, ranges)
  const { baseClass, startClass, continuationClass } = listClasses(state, node, selfMark)
  const tree = syntaxTree(state)
  // 行没有 li 外壳，续行也没有 ListMark。把语法树里已有的归属带到导出层，
  // 表格、空行与父项续文才不会被误认成另一项；这里只记录位置，不另存内容。
  const path: { list: number; item: number; quotes: number; start?: number }[] = []
  const ancestors: SyntaxNode[] = []
  for (let ancestor: SyntaxNode | null = node; ancestor; ancestor = ancestor.parent) ancestors.unshift(ancestor)
  let quotes = 0
  for (const ancestor of ancestors) {
    if (ancestor.name === 'Blockquote') quotes++
    if (ancestor.name !== 'ListItem') continue
    const list = ancestor.parent!
    const mark = ancestor.getChild('ListMark')
    const start = list.name === 'OrderedList' && mark ? Number.parseInt(state.sliceDoc(mark.from, mark.to), 10) : undefined
    path.push({ list: list.from, item: ancestor.from, quotes, ...(start === undefined ? {} : { start }) })
  }
  const attributes = { 'data-list-path': JSON.stringify(path) }
  // 待办项的正文在 Task 节点里，和普通段落一样认。
  const paragraphs = [...node.getChildren('Paragraph'), ...node.getChildren('Task')]
  const fences = node.getChildren('FencedCode')
  const hasQuote = node.getChild('Blockquote') !== null

  // 子列表之前的行一定是这一项自己的（包括项里的空行），不用问语法树。
  let ownEnd = node.to
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name === 'BulletList' || child.name === 'OrderedList') {
      ownEnd = child.from
      break
    }
  }

  const first = state.doc.lineAt(node.from).number
  const parsed = parseListLine(state.doc.line(first).text)
  const ownLast = state.doc.lineAt(Math.max(node.from, node.to - 1)).number
  // 同一列表的相邻项目间空行保留 data-list-path 供导出/复制拼接，但不挂 cm-md-li 缩进类，
  // 避免退出列表或删行后光标停在 1.5em 缩进位置、打字才跳回左边缘。
  let last = node.nextSibling?.name === 'ListItem' ? state.doc.lineAt(node.nextSibling.from).number - 1 : ownLast
  // 项末尾尚未输入的缩进空段通常在 ListItem 节点之外，仍沿用该项正文的排版。
  if (last === ownLast && parsed) {
    for (let n = last + 1; n <= state.doc.lines; n++) {
      const text = state.doc.line(n).text
      const prefix = QUOTE_PREFIX_RE.exec(text)?.[0] ?? ''
      const body = text.slice(prefix.length)
      if (countQuotes(prefix) !== quotes || body.trim()) break
      if (expandIndent(body) >= parsed.lead + parsed.markerWidth) last = n
      else if (n > last + 1) break
    }
  }
  for (let n = first; n <= last; n++) {
    const line = state.doc.line(n)
    const isBlank = line.text.replace(QUOTE_PREFIX_RE, '').trim() === ''
    const quotePrefix = QUOTE_PREFIX_RE.exec(line.text)?.[0] ?? ''
    let innerQuote = false
    if (hasQuote && n <= ownLast) {
      let part: SyntaxNode | null = tree.resolveInner(Math.min(tree.length, line.to), -1)
      for (; part && part.name !== 'ListItem'; part = part.parent) {
        if (part.name === 'Blockquote') innerQuote = true
      }
      if (n > first && part && part.from !== node.from) continue
      if (!part) innerQuote = false
    }
    if (n > first && n <= ownLast && line.to <= ownEnd) {
      // 用户在空列表项按回车退出列表后直接顶格打字，CommonMark 仍把无缩进的下一行算作懒续行；
      // 没有缩进的非空行已经退出列表，不该继续挂列表缩进和归属。
      const body = line.text.replace(QUOTE_PREFIX_RE, '')
      if (!innerQuote && body.trim() !== '' && !/^[ \t]/.test(body)) break
    }
    if (ownEnd < node.to && n <= ownLast && line.to > ownEnd) {
      // 子列表里的行：问语法树，包住这一行的**最内层** ListItem 得是我自己。
      // 位置取行内第一个非空白字符（跳过引用前缀与缩进）——从行首问会问到外层那一项。
      const quoteLen = QUOTE_PREFIX_RE.exec(line.text)?.[0].length ?? 0
      const indent = /^[ \t]*/.exec(line.text.slice(quoteLen))?.[0].length ?? 0
      const at = Math.min(line.from + quoteLen + indent, line.to)
      let owner: SyntaxNode | null = tree.resolveInner(at, 1)
      while (owner && owner.name !== 'ListItem') owner = owner.parent
      if (!owner || owner.from !== node.from) continue
      const body = line.text.slice(quoteLen)
      if (!innerQuote && body.trim() !== '' && !/^[ \t]/.test(body)) break
    }
    const paragraph = paragraphs.find(block => block.from <= line.to && block.to > line.from)
    const lead = /^[ \t]*/.exec(line.text.replace(QUOTE_PREFIX_RE, ''))![0]
    const emptyBody = n > first && isBlank && parsed && expandIndent(lead) >= parsed.lead + parsed.markerWidth
    const lineAttrs = {
      ...attributes,
      ...(paragraph ? { 'data-list-paragraph': String(paragraph.from) } : {}),
    }
    const lineClass = n > first && isBlank && !emptyBody && !innerQuote
      ? `${baseClass} cm-md-li-blank` : n === first ? startClass : continuationClass
    ranges.push({ from: line.from, to: line.from, deco: Decoration.line({ class: lineClass, attributes: lineAttrs }) })
    if (emptyBody && lead) {
      const from = line.from + quotePrefix.length
      ranges.push({ from, to: from + lead.length, deco: hideLinePrefix })
    }
    // 列表项里的围栏代码：代码块已经从列表正文列画起，藏掉属于列表的那几列缩进，
    // 代码自己多出来的缩进照常显示（复制、导出读的也是显示出来的代码）。
    if (n > first && !isBlank && parsed && !innerQuote && fences.some(code => code.from <= line.to && code.to >= line.from)) {
      const quoteLen = QUOTE_PREFIX_RE.exec(line.text)?.[0].length ?? 0
      const length = containerIndentLength(line.text.slice(quoteLen), parsed.lead + parsed.markerWidth, 'body')
      if (length > 0) ranges.push({ from: line.from + quoteLen, to: line.from + quoteLen + length, deco: hideLinePrefix })
    }
    // 列表项内的普通缩进续行：CSS 的 cm-md-li-* 已经给了对应层级的左缩进，
    // 藏掉行首源码里属于列表的对齐空格/制表符，避免屏幕上叠出双倍缩进。多打的空格是正文，照常显示。
    if (n > first && !isBlank && paragraph) {
      const quoteLen = QUOTE_PREFIX_RE.exec(line.text)?.[0].length ?? 0
      const hideFrom = line.from + quoteLen
      const hideTo = line.from + structuralPrefixLength(state.doc, tree, line)
      const atLead = tree.resolveInner(hideFrom, 1).name
      if (hideTo > hideFrom && (atLead === 'Paragraph' || atLead === 'ListItem' || atLead === 'Task')) {
        ranges.push({ from: hideFrom, to: hideTo, deco: hideLinePrefix })
      }
    }
  }
}

// 同一视觉位置只保留一个键盘落点。成对标记取外侧，行首结构取正文侧。
const hiddenOpening = Decoration.replace({ hiddenEdge: -1 })
const hiddenClosing = Decoration.replace({ hiddenEdge: 1 })
const hideLinePrefix = Decoration.replace({ linePrefix: true })

/**
 * 藏掉一个标记字符，**连同它后面那个空格**。
 *
 * markdown 的标记（`#`、`>`）与正文之间那个空格不属于标记节点，只藏标记的话，
 * 标题与引用的文字会比正文右移一个字：`# 标题` 藏掉 `#` 剩下 ` 标题`。
 * 这个偏移很小，但正是「前置对齐不对」的全部来源。
 */
function hideMarker(state: EditorState, from: number, to: number, ranges: DecorationRange[], visible = false, linePrefix = false): void {
  const next = to < state.doc.length ? state.doc.sliceString(to, to + 1) : ''
  // 空格不可能是换行，所以 to + 1 不会越到下一行
  const end = next === ' ' || next === '\t' ? to + 1 : to
  // 光标在这一行时标记要露出来（这是「当前行看源码」的手感），但它不属于正文。
  // 给它一个类名，复制和导出才认得出它并丢掉：2026-09-26 发现，在一行里选一段带加粗的
  // 文字，纯文本里带着 `**`，因为标记只在光标离开这一行时才从 DOM 里消失。
  ranges.push({ from, to: end, deco: visible ? MARK({ class: 'cm-md-marker' }) : linePrefix ? hideLinePrefix : hiddenClosing })
}

interface DecorationRange {
  from: number
  to: number
  deco: Decoration
}

/** 一个区间（属性区）。 */
interface Range {
  from: number
  to: number
}

/** 位置是否落在某个区间内。区间为 null 时永远不命中。 */
function inRange(range: Range | null, pos: number): boolean {
  return !!range && pos >= range.from && pos < range.to
}

/**
 * 遍历语法树，跳过属性区。
 *
 * 属性区里是 YAML，不是 markdown：`- `、`---`、`**`、`#` 在那里都只是普通字符。
 * 解析器不认 YAML，会把它们解析成列表项、分隔线、加粗，所以在这里统一挡掉，
 * 而不是让每个收集器各写一遍判断。
 *
 * `Document` 不能跳过：它的起点就是属性区的起点，跳过它整棵树都不用看了。
 */
function iterateContent(
  state: EditorState,
  front: Range | null,
  enter: (node: SyntaxNodeRef) => boolean | void,
): void {
  syntaxTree(state).iterate({
    enter: (node) => {
      if (front && node.name !== 'Document' && inRange(front, node.from)) return false
      return enter(node)
    },
  })
}

/**
 * 编辑器当前是否有焦点。
 *
 * 「光标所在行显示源码」是给**正在编辑**的那一行用的。但打开文件时 CodeMirror 的默认光标
 * 就在第 0 位，于是第一行会一直显示 `# **标题**` 这样的源码：用户没点过它，看起来就是个
 * bug（2026-09-26 报的）。所以判据里加上焦点：没有焦点，就没有「正在编辑」的那一行。
 */
export const setEditorFocus = StateEffect.define<boolean>()

export const editorFocusField = StateField.define<boolean>({
  create: () => false,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setEditorFocus)) return effect.value
    }
    return value
  },
})

function editorFocused(state: EditorState): boolean {
  return state.field(editorFocusField, false) ?? false
}

/**
 * 导出时的「干净」开关。
 *
 * 导出的是一篇文档，不是编辑器此刻的样子：正在编辑的那一行显形的源码、
 * 光标、选区都不该跟着进 PDF。导出前把它打开，导出后关掉。
 */
/**
 * 文档自己的 `file://` URL。
 *
 * 文件里写的是 `![](img/a.png)` 这样的**相对**路径——那是用户文件里真实存在的一串字，
 * 不许改（改了就等于保存时动用户的文件）。但浏览器要的是一个能加载的绝对地址，
 * 所以解析放在画图这一刻做，用文档自己的 URL 当基准。
 *
 * 值同时留在模块变量里：换文件会重建整个 EditorState，field 会被 create 重置，
 * 只有模块变量能跨过去。
 */
let documentFileUrl: string | null = null

/** 编辑器还没建起来时也要能先记下基准，否则第一张图会按空基准解析。 */
export function primeDocumentFileUrl(url: string | null): void {
  documentFileUrl = url
}

/**
 * 异步画出来的东西（图、公式）会改变块级 widget 的高度，而这个高度是 CodeMirror 在
 * 渲染那一刻量过就记住的。它变高之后，下面每一行屏幕上所在的位置都比 CodeMirror 记的
 * 低，鼠标点正文时光标就落到下一行（#199 里那张图那一条）。画完让编辑器重新量一次。
 *
 * widget 拿不到 view（WidgetType 没有这个入口），所以创建 view 的时候记一份在这里。
 */
let measureHost: EditorView | null = null

export function setMeasureHost(view: EditorView | null): void {
  measureHost = view
}

function remeasureAfterDraw(): void {
  if (!measureHost) return
  const view = measureHost
  try {
    // 只喊 requestMeasure 不管用：CodeMirror 判断「内容要不要重新量」看的是内容元素
    // 自己的高度变没变，而 `.cm-content` 带着它自带的 `min-height: 100%`，永远至少
    // 一屏高，里面的块长高了它也不变。量之前先把这个下限撤掉，高度差异就露出来了；
    // 量完（write 阶段）放回去，屏幕上什么也看不见。
    const dom = view.contentDOM
    dom.style.minHeight = '0'
    view.requestMeasure({
      read: () => null,
      write: () => {
        dom.style.minHeight = ''
      },
    })
  } catch {
    // view 已经销毁了就什么也不用做
  }
}

export const setDocumentFileUrlEffect = StateEffect.define<string | null>()

export const documentFileUrlField = StateField.define<string | null>({
  create: () => documentFileUrl,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setDocumentFileUrlEffect)) {
        documentFileUrl = effect.value
        return effect.value
      }
    }
    return value
  },
})

/**
 * 外壳可以接管图片地址的解析：例如宿主用自定义 scheme 托管磁盘图片（`file://` 在
 * 那里加载不了），或者相对路径解析后还要带上访问令牌。收到的是去掉尖括号的原始地址
 * 和当前文档的 fileUrl；返回 null 表示不接管，按默认规则解析。只影响画到屏幕上的
 * 地址，文件里写的那串路径不动。在创建编辑器或载入文档之前设置。
 */
export type ImageUrlResolver = (src: string, base: string | null) => string | null
let imageUrlResolver: ImageUrlResolver | null = null

export function setImageUrlResolver(resolver: ImageUrlResolver | null): void {
  imageUrlResolver = resolver
}

/** 把文件里的图片地址解析成浏览器能加载的地址。 */
function resolveImageSrc(raw: string, base: string | null): string {
  const value = raw.trim().replace(/^<|>$/g, '')
  const custom = imageUrlResolver?.(value, base)
  if (custom != null) return custom
  if (/^(?:https?:|file:|data:|blob:)/i.test(value)) return value
  if (!base) return value
  try {
    return new URL(value.replaceAll('\\', '/'), base).href
  } catch {
    return value
  }
}

/** `![alt](src)` / `![alt](<src> "title")`。解析不了就返回 null，退回源码。 */
function parseImage(source: string): { alt: string; src: string } | null {
  const match = /^!\[([^\]]*)\]\(\s*(<[^>]*>|[^)\s]+)(?:\s+"[^"]*")?\s*\)$/.exec(source.trim())
  if (!match) return null
  return { alt: match[1], src: match[2] }
}

/**
 * 图片。
 *
 * 加载不出来就把源码原样放回去——和公式、mermaid 一样的规矩：宁可难看，不吞用户的字。
 * 点击图片不需要额外处理：光标落进这一行，这一行就退回源码，路径可以直接改。
 */
/**
 * 被替换掉的块都在自己身上带着「我在文档里的哪一段」。
 *
 * 点一下它就要能回到源码里改（#138：换内核之后表格、图、图片点进去没反应，而 2.6 是
 * 可以改的）。公式从第一天就是这么做的，这里把同一件事推广到每个替换块，
 * 由 editor.ts 里一个统一的点击处理器收尾。
 */
function withSourceRange<T extends HTMLElement>(el: T, from: number, to: number): T {
  el.dataset.sourceFrom = String(from)
  el.dataset.sourceTo = String(to)
  return el
}

class ImageWidget extends WidgetType {
  constructor(
    readonly src: string,
    readonly alt: string,
    readonly source: string,
    readonly from: number,
    readonly to: number,
  ) {
    super()
  }

  eq(other: ImageWidget): boolean {
    return other.src === this.src && other.alt === this.alt && other.from === this.from && other.to === this.to
  }

  toDOM(): HTMLElement {
    const wrap = document.createElement('span')
    wrap.className = 'cm-md-image'
    withSourceRange(wrap, this.from, this.to)
    const img = document.createElement('img')
    img.src = this.src
    img.alt = this.alt
    img.addEventListener('load', () => {
      remeasureAfterDraw()
    })
    img.addEventListener('error', () => {
      wrap.classList.add('cm-md-image-failed')
      wrap.textContent = this.source
      remeasureAfterDraw()
    })
    wrap.appendChild(img)
    return wrap
  }
}

export const setCleanExport = StateEffect.define<boolean>()

export const cleanExportField = StateField.define<boolean>({
  create: () => false,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setCleanExport)) return effect.value
    }
    return value
  },
})

function exportingCleanly(state: EditorState): boolean {
  return state.field(cleanExportField, false) ?? false
}

/**
 * 判断某个位置是否落在光标/选区所在的行上。
 * 判断粒度是「行」而不是「精确区间」：光标所在的这一行，标记全部显形，
 * 这样用户点一下就能看到并修改原始语法，不需要精确点到标记上。
 */
/**
 * 什么时候把标记的源码露出来：**永远不露**。
 *
 * 曾经是「光标所在的那一行露源码，方便改标记」（2026-09-26 定的）。2026-10-06 取消：
 * 渲染模式就该是一篇干净的排版，要改标记直接去源码模式（⌘/）。两个函数留着，是因为
 * 十来处调用点表达的都是同一件事，改判据只需要动这里。
 */
function isActiveLine(_state: EditorState, _pos: number): boolean {
  return false
}

/** 行内的替换区间（链接地址、图片源码）不在露源码之列：那些文字本来就在眼前。 */
function isActiveRange(_state: EditorState, _from: number, _to: number): boolean {
  return false
}

/**
 * 闭合代码块的收尾围栏。渲染时它只是语法：非空代码块里整行收起，代码块在最后一行代码处结束；
 * 两条围栏紧挨着的空代码块把这一行留作输入位置，光标只停在围栏前面。
 *
 * codeEnd 是光标在块内最后能停的位置（最后一行代码的行尾；空代码块是围栏前面）。
 * atomEnd 多包住收尾行后面的换行：和块间分隔的隐藏区间重叠，光标不会停在两段之间的那一点上。
 */
export interface FenceTail {
  block: number
  codeEnd: number
  fenceStart: number
  fenceEnd: number
  atomEnd: number
  empty: boolean
  draft: boolean
  /** 收尾行在围栏前的容器前缀（引用的 `>`、列表缩进），新起代码行照它写。 */
  prefix: string
}

export function closingFence(state: EditorState, fence: SyntaxNode): FenceTail | null {
  const open = state.doc.lineAt(fence.from)
  const mark = fence.lastChild
  if (!mark || mark.name !== 'CodeMark' || mark.from <= open.to) return null
  const close = state.doc.lineAt(mark.from)
  const empty = close.number === open.number + 1
  const cursor = state.selection.main
  // 上下经过已有的空块时保留可输入的空行。开始打字后目标列清空，沿用原来的围栏编辑规则。
  const draft = empty && cursor.goalColumn === undefined && !exportingCleanly(state) && cursor.from >= open.from && cursor.to <= open.to
  return {
    draft,
    block: fence.from,
    codeEnd: empty && !draft ? mark.from : state.doc.line(close.number - 1).to,
    fenceStart: mark.from,
    fenceEnd: close.to,
    atomEnd: close.to < state.doc.length ? close.to + 1 : close.to,
    empty,
    prefix: state.sliceDoc(close.from, mark.from),
  }
}

/** 光标就在围栏字符后面：用户正亲手敲收尾围栏，照常显示，离开这一行才收起。 */
function typingFence(state: EditorState, tail: FenceTail): boolean {
  const main = state.selection.main
  return !exportingCleanly(state) && main.from > tail.fenceStart && main.to <= tail.fenceEnd
}

/**
 * pos 所在（或紧贴着）的围栏代码块。属性区里的 YAML 也会被解析成 Markdown，那里的反引号不是代码块。
 */
export function fencedCodeAt(state: EditorState, pos: number, sides: readonly (-1 | 1)[] = [-1, 1]): SyntaxNode | null {
  const tree = syntaxTree(state)
  for (const side of sides) {
    for (let node: SyntaxNode | null = tree.resolveInner(pos, side); node; node = node.parent) {
      if (node.name !== 'FencedCode') continue
      if (node.from > pos || pos > node.to) break
      if (frontmatterEnd(state) > node.from) return null
      return node
    }
  }
  return null
}

// 属性区的范围按文档缓存：选区更新时会反复问，不能每次把整篇转成字符串再扫。
const frontmatterEnds = new WeakMap<object, number>()
export function frontmatterEnd(state: EditorState): number {
  if (state.doc.sliceString(0, 3) !== '---') return 0
  let end = frontmatterEnds.get(state.doc)
  if (end === undefined) {
    end = frontmatterRange(state.doc.toString())?.to ?? 0
    frontmatterEnds.set(state.doc, end)
  }
  return end
}

/** 光标正在敲的那条收尾围栏所在代码块的起点，没有返回 -1。选区移进移出这个状态时要重画。 */
function typingFenceKey(state: EditorState): number {
  const fence = fencedCodeAt(state, state.doc.lineAt(state.selection.main.from).to)
  const tail = fence && closingFence(state, fence)
  if (tail?.draft) return tail.block
  return tail && typingFence(state, tail) ? tail.fenceStart : -1
}

/** from 处的围栏标记是不是正在亲手敲的收尾围栏。 */
function typingClosingMark(state: EditorState, fence: SyntaxNode, from: number): boolean {
  if (fence.lastChild?.from !== from) return false
  const tail = closingFence(state, fence)
  return !!tail && typingFence(state, tail)
}

/**
 * 块级 widget（图、HTML 块、块公式）的判据：光标落进块里就露源码。
 *
 * 这些块是把**整段源码**替换成渲染结果的，光标一落进去，打出来的字写进的是被盖住的
 * 源码。所以光标进块时把源码露出来，点走再渲染回去（2026-10-15 对 #153 的裁定）。
 * 表格不在此列：它保留为文字装饰，在单元格里直接改（table-editing.ts）。
 *
 * 行内的标记不在此列（2026-10-06 定）：光标所在的行不再整行露源码，要改标记去源码模式。
 * 两端都算在内：点图表落在源码第一行开头，那是块的起点，也算「在里面」。
 */
function isBlockActive(state: EditorState, from: number, to: number): boolean {
  const sel = state.selection.main
  return !exportingCleanly(state) && sel.from >= from && sel.to <= to
}

// ─── 公式 ────────────────────────────────────────────────────────────────────

/**
 * 画一个公式。
 *
 * 渲染失败时把源码原样放回去（`cm-md-math-error`），宁可难看也不丢字。
 */
function mathElement(code: string, block: boolean): HTMLElement {
  const el = document.createElement(block ? 'div' : 'span')
  el.className = block ? 'cm-md-math cm-md-math-block' : 'cm-md-math cm-md-math-inline'
  try {
    el.innerHTML = katex.renderToString(code, {
      displayMode: block,
      throwOnError: true,
      // 公式里可能带用户写的 HTML，KaTeX 的 trust 默认关闭，保持关闭
      trust: false,
    })
  } catch {
    el.textContent = (block ? '$$' : '$') + code + (block ? '$$' : '$')
    el.classList.add('cm-md-math-error')
  }
  return el
}

/**
 * 公式渲染。判定交给 math-scan.ts（照 Obsidian 的保守规则），这里只负责画。
 *
 * 行内公式用 Widget 覆盖原文，而不是把 `$x$` 藏起来再插一段渲染结果：
 * 两者视觉相同，覆盖的写法不必分别处理两个定界符的位置。
 *
 * 行内公式只有选区严格落在节点内部才展开；边界和跨节点选区保持原子渲染。
 *
 * widget 上带着源码区间（见 `withSourceRange`）：点它要能就地编辑，
 * 而 DOM 里除了这里没有别的地方知道这段公式在缓冲区里的位置。
 */
class MathWidget extends WidgetType {
  constructor(
    readonly code: string,
    readonly block: boolean,
    readonly from: number,
    readonly to: number,
  ) {
    super()
  }

  eq(other: MathWidget): boolean {
    return other.code === this.code && other.block === this.block && other.from === this.from && other.to === this.to
  }

  ignoreEvent(event: Event): boolean {
    return this.block || event.type !== 'mousedown'
  }

  toDOM(): HTMLElement {
    return withSourceRange(mathElement(this.code, this.block), this.from, this.to)
  }
}

/**
 * 无序列表的圆点。
 *
 * CM6 里没有 `ul`/`li` 元素，`-` 只是一段普通文字，圆点得自己画。
 * 有序列表的序号不画：它是文件里的字，屏幕上就该是那个字（增删列表项时由
 * list-renumber.ts 把序号写回文件，不是靠画出来的假数字）。
 */
class ListBulletWidget extends WidgetType {
  // 每次重建装饰都会新建圆点；不认同类为相等，CodeMirror 会把整篇的列表行都当成变了，
  // 重画 DOM，视口外的行还会丢掉量好的高度改用估算，上方内容整体移位。
  eq(other: WidgetType): boolean { return other instanceof ListBulletWidget }
  toDOM(): HTMLElement {
    const span = document.createElement('span')
    span.className = 'cm-md-li-bullet cm-md-li-marker'
    span.textContent = '•'
    return span
  }
}

/** 数一个列表项的嵌套深度（往上数几层 ListItem）。 */
function listDepth(node: SyntaxNode): number {
  let depth = 0
  let cur: SyntaxNode | null = node.parent
  while (cur) {
    if (cur.name === 'ListItem') depth++
    cur = cur.parent
  }
  return depth
}

/** 严格内部：触碰外边界或跨过节点的选区都不展开。 */
function isInlineMathActive(state: EditorState, from: number, to: number): boolean {
  return !exportingCleanly(state) && state.selection.ranges.some(sel => sel.from > from && sel.to < to)
}

/**
 * 扫描公式并压入装饰。源码区间同时供导航与 atomicRanges 使用。
 *
 * 行内公式也登记成活动区：选区只变不改文档时，装饰层靠活动区判断要不要重算，
 * 不登记的话光标在同一行移进公式不会展开源码。
 */
function collectMath(
  state: EditorState,
  math: MathRange[],
  ranges: DecorationRange[],
  zones: ActiveZone[],
): void {
  if (!math.length) return
  // 外层格式可以恰好只包住公式。它不是公式内部的 Markdown 装饰；边界要包住
  // 整个替换 widget，也要排在同范围的源码 mark 外面，复制时才能自然继承样式。
  const inlineEnds = new Map(math.filter(range => !range.block).map(range => [range.from, range.to]))
  const enclosingMarks = new Set<DecorationRange>()
  for (const item of ranges) {
    if (!item.deco.point && inlineEnds.get(item.from) === item.to) {
      item.deco = MARK({ ...item.deco.spec, inclusive: true })
      enclosingMarks.add(item)
    }
  }
  for (const range of math) {
    zones.push({ from: range.from, to: range.to, kind: range.block ? 'block' : 'inline' })
    const opening = state.doc.sliceString(range.from, range.from + 2)
    const delim = opening === '$$' || opening[0] === '\\' ? 2 : 1
    const inlineMath = range.block ? undefined : { delim }
    if (range.block ? isBlockActive(state, range.from, range.to) : isInlineMathActive(state, range.from, range.to)) {
      // 公式源码不能再被 Markdown 的强调、链接等行内装饰遮住。
      if (!range.block) for (let i = ranges.length - 1; i >= 0; i--) {
        const item = ranges[i]
        if (item.from >= range.from && item.to <= range.to && item.from !== item.to &&
            !enclosingMarks.has(item) && !item.deco.spec.class?.includes('cm-md-table-')) ranges.splice(i, 1)
      }
      if (!range.block) ranges.push({ from: range.from, to: range.to, deco: MARK({ class: 'cm-md-math-source', inclusive: true, inlineMath }) })
      ranges.push({ from: range.from, to: range.from + delim, deco: MARK({ class: 'cm-md-marker' }) })
      ranges.push({ from: range.to - delim, to: range.to, deco: MARK({ class: 'cm-md-marker' }) })
    } else {
      ranges.push({ from: range.from, to: range.to,
        deco: Decoration.replace({ widget: new MathWidget(range.code, range.block, range.from, range.to), inlineMath }) })
    }
  }
  if (enclosingMarks.size) {
    // CM 把同范围、同 startSide 的后一个 mark 放外层。源码 wrapper 必须在格式
    // 里面，否则清洁复制读取源码 textContent 时会越过被包在里面的颜色/链接。
    let kept = 0
    for (const item of ranges) if (!enclosingMarks.has(item)) ranges[kept++] = item
    ranges.length = kept
    for (const item of enclosingMarks) ranges.push(item)
  }
}

/** 只查当前位置附近已计算的装饰，不为每个方向键重新扫描文档。 */
function enterInlineMath(view: EditorView, direction: -1 | 1): boolean {
  if (view.composing || !view.state.selection.main.empty || view.state.selection.ranges.length !== 1 || exportingCleanly(view.state)) return false
  const head = view.state.selection.main.head
  let anchor: number | undefined
  view.state.field(livePreviewField).between(head, head, (from, to, value) => {
    if (!value.spec.inlineMath || !(value.spec.widget instanceof MathWidget)) return
    if (direction === 1 && from === head) anchor = from + value.spec.inlineMath.delim
    if (direction === -1 && to === head) anchor = to - value.spec.inlineMath.delim
  })
  if (anchor === undefined) return false
  view.dispatch({ selection: EditorSelection.create([EditorSelection.cursor(anchor, direction)]), scrollIntoView: true, userEvent: 'select' })
  return true
}

const inlineMathNavigation = [
  // 在表格、列表自己的导航前处理公式边界，其余按键交还原来的规则。
  Prec.highest(keymap.of([
    { key: 'ArrowRight', run: view => enterInlineMath(view, 1) },
    { key: 'ArrowLeft', run: view => enterInlineMath(view, -1) },
    { key: 'Delete', run: view => enterInlineMath(view, 1) },
    { key: 'Backspace', run: view => enterInlineMath(view, -1) },
  ])),
  Prec.highest(EditorView.domEventHandlers({
    mousedown(event, view) {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || view.composing) return false
      let widget = (event.target as HTMLElement).closest<HTMLElement>('.cm-md-math-inline[data-source-from]')
      if (!widget || exportingCleanly(view.state)) return false
      // 表格空单元格或临时段落输入框若仍在组字，先在旧选区下失焦提交，避免组字内容写入点中的公式位置。
      const activeInput = view.dom.ownerDocument.activeElement
      if (activeInput instanceof HTMLElement && activeInput.closest('.cm-md-table-input, .cm-md-table-paragraph-input') && view.contentDOM.contains(activeInput)) {
        activeInput.blur()
        if (!widget.isConnected) {
          widget = view.dom.ownerDocument.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('.cm-md-math-inline[data-source-from]') ?? null
          if (!widget) return false
        }
      }
      const from = Number(widget.dataset.sourceFrom), to = Number(widget.dataset.sourceTo)
      const rect = widget.getBoundingClientRect()
      if (rect.width <= 0 || event.clientX < rect.left || event.clientX > rect.right) return false
      const delim = view.state.sliceDoc(from, from + 2) === '$$' || view.state.sliceDoc(from, from + 1) === '\\' ? 2 : 1
      const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width))
      let anchor = from + delim + Math.round(ratio * (to - from - 2 * delim))
      if (!event.shiftKey) {
        const contentFrom = from + delim
        const offset = inlineMathClickOffset(widget, event.target as Element, view.state.sliceDoc(contentFrom, to - delim),
          event.clientX, event.clientY, anchor - contentFrom)
        if (offset !== undefined) anchor = contentFrom + offset
      }
      // 不把 UTF-16 代理对劈开。
      if (anchor > from + delim && /[\uDC00-\uDFFF]/.test(view.state.sliceDoc(anchor, anchor + 1))) anchor--
      event.preventDefault()
      const selection = event.shiftKey
        ? EditorSelection.single(view.state.selection.main.anchor, ratio < 0.5 ? from : to)
        : EditorSelection.create([EditorSelection.cursor(anchor)])
      view.dispatch({ selection, userEvent: 'select.pointer' })
      view.contentDOM.focus({ preventScroll: true })
      return true
    },
  })),
]

const inlineMathAtoms = new WeakMap<DecorationSet, DecorationSet>()
const inlineMathAtomicRanges = EditorView.atomicRanges.of(view => {
  const decorations = view.state.field(livePreviewField)
  let atoms = inlineMathAtoms.get(decorations)
  if (!atoms) {
    atoms = decorations.update({ filter: (_from, _to, value) => !!value.spec.inlineMath && value.spec.widget instanceof MathWidget })
    inlineMathAtoms.set(decorations, atoms)
  }
  return atoms
})

// ─── 高亮 `==文字==` ─────────────────────────────────────────────────────────
//
// 这是本站自己的语法（milkdown 时代由 highlight.ts 定义）。文本优先之后它只需要
// 一条装饰：把 `==` 藏起来、给中间加个底色。没有节点要建，也没有规则要注册。

/** `==高亮==` 的匹配。不吃跨行，也不吃空的 `====`。 */
const HIGHLIGHT_RE = /(?<![=])==(?!=)([^=\n]+?)==(?!=)/g

function collectTableBounds(tree: ReturnType<typeof syntaxTree>, front: Excluded | null): { tables: Excluded[]; cells: Excluded[] } {
  const tables: Excluded[] = []
  const cells: Excluded[] = []
  tree.iterate({
    enter: (node) => {
      if (front && node.from < front.to) return false
      if (node.name === 'Table') {
        tables.push({ from: node.from, to: node.to })
      } else if (node.name === 'TableCell') {
        cells.push({ from: node.from, to: node.to })
        return false
      }
    },
  })
  return { tables, cells }
}

// 语法树按起点有序，但属性区和代码可能重叠。先合并，随后按终点二分。
function mergedExclusions(ranges: Excluded[]): Excluded[] {
  const result: Excluded[] = []
  for (const range of ranges) {
    const last = result.at(-1)
    if (last && range.from <= last.to) last.to = Math.max(last.to, range.to)
    else result.push({ ...range })
  }
  return result
}

function firstOverlap(ranges: Excluded[], start: number): number {
  let lo = 0, hi = ranges.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (ranges[mid].to <= start) lo = mid + 1
    else hi = mid
  }
  return lo
}

function sliceExcluded(excluded: Excluded[], from: number, to: number): Excluded[] {
  const out: Excluded[] = []
  for (let i = firstOverlap(excluded, from); i < excluded.length; i++) {
    const e = excluded[i]
    if (e.from >= to) break
    out.push({ from: Math.max(e.from, from) - from, to: Math.min(e.to, to) - from })
  }
  return out
}

function scanDocumentMath(text: string, excluded: Excluded[], tables: Excluded[], cells: Excluded[]): MathRange[] {
  if (!tables.length) return scanMath(text, excluded)
  // 表外排除整张表格，表内逐格独立扫描，避免公式跨 `|` 格线或跨表格行配对破坏列结构。
  const out = scanMath(text, [...excluded, ...tables])
  for (const cell of cells) {
    const slice = text.slice(cell.from, cell.to)
    if (!/[$\\]/.test(slice)) continue
    const inner = scanMath(slice, sliceExcluded(excluded, cell.from, cell.to))
    for (const r of inner) {
      // 格内的 `\|` 是表格层的转义，交给 KaTeX 前按 GFM 还原，否则会画成 ‖。
      out.push({ from: cell.from + r.from, to: cell.from + r.to, code: unescapeTablePipes(r.code), block: false })
    }
  }
  out.sort((a, b) => a.from - b.from)
  return out
}

function collectHighlight(
  state: EditorState,
  text: string,
  ranges: DecorationRange[],
  excluded: Excluded[],
  tables: Excluded[] = [],
  cells: Excluded[] = [],
): void {
  if (!text.includes('==')) return
  const scanSlice = (slice: string, offset: number, blocked: Excluded[]) => {
    HIGHLIGHT_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = HIGHLIGHT_RE.exec(slice)) !== null) {
      const start = offset + match.index
      const end = start + match[0].length
      if (blocked[firstOverlap(blocked, start)]?.from < end) continue
      const active = isActiveLine(state, start)
      // 藏定界符，给中间那段加底色；光标在这一行时定界符露出来，但仍要能认出来
      const delimiter = (edge: Decoration) =>
        active ? MARK({ class: 'cm-md-marker' }) : edge
      ranges.push({ from: start, to: start + 2, deco: delimiter(hiddenOpening) })
      ranges.push({ from: end - 2, to: end, deco: delimiter(hiddenClosing) })
      ranges.push({ from: start + 2, to: end - 2, deco: MARK({ inlineFormat: true, class: 'cm-md-highlight' }) })
    }
  }
  if (!tables.length) {
    scanSlice(text, 0, excluded)
    return
  }
  scanSlice(text, 0, mergedExclusions([...excluded, ...tables].sort((a, b) => a.from - b.from)))
  for (const cell of cells) {
    const slice = text.slice(cell.from, cell.to)
    if (!slice.includes('==')) continue
    scanSlice(slice, cell.from, excluded)
  }
}

// ─── 任务列表的复选框 ────────────────────────────────────────────────────────

/**
 * `- [ ]` / `- [x]` 的方括号画成真的复选框。
 *
 * 这里只是「画」：点击行为在 editor.ts 里，它改写源码里的那一个字符。
 * 也就是说勾选是**一次真的文本编辑**，可撤销、可保存，不是藏在某棵树里的状态。
 */
class TaskCheckboxWidget extends WidgetType {
  constructor(readonly checked: boolean) {
    super()
  }

  eq(other: TaskCheckboxWidget): boolean {
    return other.checked === this.checked
  }

  toDOM(): HTMLElement {
    const box = document.createElement('span')
    box.className = this.checked ? 'cm-md-task cm-md-task-checked cm-md-li-marker' : 'cm-md-task cm-md-li-marker'
    box.textContent = this.checked ? '☑' : '☐'
    return box
  }
}

function collectTaskItems(state: EditorState, ranges: DecorationRange[], front: Range | null): void {
  iterateContent(state, front, (node) => {
      if (node.name !== 'TaskMarker') return
      // 所在列表标记后面必须跟普通空格才算成型待办（避免 `-\t[ ] ` 仅凭 Tab 就渲染成复选框）
      let ancestor = node.node.parent
      while (ancestor && ancestor.name !== 'ListItem') ancestor = ancestor.parent
      const selfMark = ancestor?.getChild('ListMark')
      if (selfMark && !hasListSpace(state, selfMark.to)) return
      // 复选框**始终**画成复选框，光标停在那一行也一样（#136）。
      // 别的标记在这一行会退回源码，好让人能改到标记本身；复选框不需要这样：
      // 勾没勾是点出来的，而 `- [ ]` 这几个字符没人会手敲，退回源码只是多一步。
      const raw = state.doc.sliceString(node.from, node.to)
      const checked = /x/i.test(raw)
      // 复选框连同后面的空格占列表标记槽，正文和续行对齐。
      const space = state.doc.sliceString(node.to, node.to + 1) === ' ' ? 1 : 0
      ranges.push({
        from: node.from,
        to: node.to + space,
        deco: Decoration.replace({ widget: new TaskCheckboxWidget(checked), linePrefix: true }),
      })
  })
}

// ─── Mermaid 图 ──────────────────────────────────────────────────────────────

/**
 * ```mermaid 代码块画成图。
 *
 * 渲染是异步的（引擎要懒加载），所以先放一个占位，画好了再原地替换。
 * 失败就把代码块原样留着——图是锦上添花，代码是用户写的东西。
 */
class MermaidWidget extends WidgetType {
  constructor(readonly code: string, readonly from: number, readonly to: number) {
    super()
  }

  eq(other: MermaidWidget): boolean {
    return other.code === this.code && other.from === this.from && other.to === this.to
  }

  toDOM(): HTMLElement {
    const wrap = document.createElement('div')
    wrap.className = 'cm-md-mermaid cm-md-mermaid-pending'
    withSourceRange(wrap, this.from, this.to)
    wrap.textContent = isChinese() ? '图表渲染中…' : 'Rendering diagram…'

    // **不指定**配色：图是画在代码块底色上的，颜色由 `--pele-*` 那组变量从主题推出来
    // （themes/editor-preview.css 的 `.cm-md-mermaid`），换主题不用重画。
    // 这里曾经按应用主题挑明暗两套调色板，可 elegant 和 bear 是浅色主题配深色代码块，
    // 于是深底上画出了浅色主题的图：连线 #333 落在 #2c2c2c 上，边缘文字几乎看不见
    // （2026-09-26 用户报的「线条和背景色太接近」）。现在没有「挑一套」这回事了。
    void renderMermaid(this.code)
      .then((svg) => {
        const surface = document.createElement('div')
        surface.className = 'cm-md-mermaid-surface'
        surface.innerHTML = svg
        wrap.replaceChildren(surface)
        wrap.classList.replace('cm-md-mermaid-pending', 'cm-md-mermaid-ready')
        // 画不下的图（被 max-width 压窄了）才真出得来控件（#129）
        attachDiagramZoom(wrap, surface)
        // 图比占位高，块高变了：不重新量，下面几行的坐标就全偏（#199）
        remeasureAfterDraw()
      })
      .catch(() => {
        // 画不出来就退回代码块，绝不吞掉用户的图
        const code = document.createElement('code')
        code.textContent = this.code
        wrap.replaceChildren('```mermaid\n', code, '\n```')
        wrap.classList.replace('cm-md-mermaid-pending', 'cm-md-mermaid-failed')
        remeasureAfterDraw()
      })
    return wrap
  }

  destroy(dom: HTMLElement): void {
    detachDiagramZoom(dom)
  }

  ignoreEvent(event: Event): boolean {
    if (!POINTER_EVENTS.has(event.type)) return false
    const target = event.target
    if (!(target instanceof Element)) return false
    // 控件上的事不给编辑器管：否则 mousedown 一落，CM 就把光标放到块里，块退回源码、图当场
    // 没了（另有一条「点渲染块跳源码」在 editor.ts，那边按控件和放大态各挡一道）。
    if (target.closest('.pele-zoom')) return true
    // 放大之后按住拖是在挪图，不是在选字
    const host = target.closest<HTMLElement>('.cm-md-mermaid')
    return !!host && isDiagramZoomed(host)
  }
}

// 编辑器管的事件里，只有指针那一小拨需要抢：滚轮、滚动、键盘都照旧归编辑器。
const POINTER_EVENTS = new Set([
  'mousedown',
  'mouseup',
  'click',
  'dblclick',
  'pointerdown',
  'pointerup',
  'touchstart',
  'touchend',
])

function collectMermaid(
  state: EditorState,
  ranges: DecorationRange[],
  front: Range | null,
  zones: ActiveZone[],
): ReadonlySet<number> {
  const replacements = new Set<number>()
  iterateContent(state, front, (node) => {
    if (node.name !== 'FencedCode') return
    const code = mermaidFenceBody(node.node, (from, to) => state.sliceDoc(from, to))
    if (!code) return
    zones.push({ from: node.from, to: node.to, kind: 'block' })
    if (isBlockActive(state, node.from, node.to)) return
    replacements.add(node.from)
    ranges.push({
      from: node.from,
      to: node.to,
      deco: Decoration.replace({ widget: new MermaidWidget(code, node.from, node.to) }),
    })
  })
  return replacements
}

// ─── 属性区（YAML frontmatter）─────────────────────────────────────────────────
//
// 属性区是笔记开头的 metadata。它**必须留在缓冲区里**（见 #109：拆出去单独保管、
// 保存时再拼回来的做法曾经把用户的 YAML 改写成非法内容），但它不该在阅读时占地方。
//
// 展示上做一件事：**收起来**。光标落在里面（准备改它）时才露出来，和「只有光标所在
// 行露源码」是同一条规则。2026-09-26 一度改成压淡显示，结果 #138 报上来：从 2.6 升
// 上来的人第一眼就看到文首多出几行 YAML，而它本来不在「所见即所得」的范围里。
// 不折叠、不画成卡片、不换成一个「属性区」按钮：那些都是拿凭空造出来的控件替掉用户
// 文件里真实存在的内容。收起时不画任何东西，布局上就像它不在。
function collectFrontmatter(
  state: EditorState,
  ranges: DecorationRange[],
  front: Range | null,
  zones: ActiveZone[],
): void {
  if (!front) return
  zones.push({ from: front.from, to: front.to, kind: 'frontmatter' })
  // 光标在里面就露。这里不看焦点：光标停在一个被收起来的块里而窗口没有焦点时，
  // 下一句敲进去的字会落在看不见的地方。
  const editing = state.selection.ranges.some(
    (range) => range.empty && range.head >= front.from && range.head <= front.to
  )
  if (editing) {
    pushBlockLines(state, front.from, front.to, 'cm-md-frontmatter', ranges)
    return
  }
  ranges.push({ from: front.from, to: front.to, deco: Decoration.replace({}) })
  // 被替换掉的那几行会留下一行空行占着位置，顶上就会多出一条空白（2.6 没有）。
  // 这一行本来就是个空壳，直接压成零高。
  const firstLine = state.doc.lineAt(front.from)
  ranges.push({ from: firstLine.from, to: firstLine.from, deco: Decoration.line({ class: 'cm-md-frontmatter-folded' }) })
}

// ─── 链接 ────────────────────────────────────────────────────────────────────

/**
 * 链接画成链接。
 *
 * `[文字](地址)` 里，地址在非编辑行藏起来：正文里只该看到链接文字（Obsidian 就是这样）。
 * 要改地址，把光标点进这一行，源码就回来了。
 *
 * 文字上带 `data-href`，而不是把整段换成 `<a>` widget：换成 widget 的话，链接文字里的
 * 加粗、行内代码就全没了。点击行为在 editor.ts 里，它认 `data-href`。
 */
/** 链接里实际显示的文字范围，渲染和文字检索共同使用。 */
export function linkTextRange(state: EditorState, node: SyntaxNode): Range | null {
  const url = node.getChild('URL')
  if (!url) return null
  const cut = state.sliceDoc(node.from, url.from).lastIndexOf('](')
  return cut > 1 ? { from: node.from + 1, to: node.from + cut } : null
}

function collectLinks(state: EditorState, ranges: DecorationRange[], front: Range | null): void {
  iterateContent(state, front, (node) => {
    if (node.name !== 'Link') return
    // 引用式链接 `[文字][引用]` 和脚注 `[^note]` 都没有 URL 子节点：
    // 前者保持原样，后者交给脚注那一节画。
    const text = linkTextRange(state, node.node)
    if (!text) return false
    if (isActiveRange(state, node.from, node.to)) return false
    const url = node.node.getChild('URL')!
    const href = state.doc.sliceString(url.from, url.to)
    ranges.push({ from: node.from, to: text.from, deco: hiddenOpening })
    ranges.push({ from: text.to, to: node.to, deco: hiddenClosing })
    ranges.push({
      from: text.from,
      to: text.to,
      deco: MARK({ inlineFormat: true, class: 'cm-md-link', attributes: { 'data-href': href } }),
    })
    return false
  })
}

// ─── 脚注 ────────────────────────────────────────────────────────────────────
//
// 引用画成上标数字，定义行压淡。悬停预览的卡片在 editor.ts 里（那是交互，不是装饰）。

class FootnoteRefWidget extends WidgetType {
  constructor(
    readonly label: string,
    readonly index: number,
  ) {
    super()
  }

  eq(other: FootnoteRefWidget): boolean {
    return other.label === this.label && other.index === this.index
  }

  toDOM(): HTMLElement {
    const sup = document.createElement('sup')
    sup.className = 'cm-md-footnote-ref'
    sup.setAttribute('data-footnote', this.label)
    sup.textContent = String(this.index)
    return sup
  }
}

function collectFootnotes(state: EditorState, text: string, ranges: DecorationRange[], front: Range | null): void {
  const numbers = footnoteNumbers(text)

  // 引用：整段 `[^note]` 换成上标数字
  FOOTNOTE_REF_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = FOOTNOTE_REF_RE.exec(text)) !== null) {
    const from = match.index
    const to = from + match[0].length
    if (front && inRange(front, from)) continue
    if (isActiveLine(state, from)) continue
    ranges.push({
      from,
      to,
      deco: Decoration.replace({ widget: new FootnoteRefWidget(match[1], numbers.get(match[1]) ?? 1) }),
    })
  }

  // 定义行：压淡，不隐藏（隐藏了用户就看不到自己写了什么）
  for (let n = 1; n <= state.doc.lines; n++) {
    const line = state.doc.line(n)
    if (!/^ {0,3}\[\^[^\]\s]+\]:/.test(line.text)) continue
    if (front && inRange(front, line.from)) continue
    ranges.push({ from: line.from, to: line.from, deco: BLOCK('cm-md-footnote-def') })
  }
}

// ─── HTML ────────────────────────────────────────────────────────────────────
//
// 文件里的 HTML 照原样画出来，但先过一遍消毒（见 html-sanitize.ts）。
// 画不出来就退回源码：和公式、mermaid 一样的规矩。

class HTMLWidget extends WidgetType {
  constructor(
    readonly source: string,
    readonly block: boolean,
    readonly from: number,
    readonly to: number,
  ) {
    super()
  }

  eq(other: HTMLWidget): boolean {
    return other.source === this.source && other.block === this.block && other.from === this.from && other.to === this.to
  }

  toDOM(): HTMLElement {
    const wrap = document.createElement(this.block ? 'div' : 'span')
    wrap.className = this.block ? 'cm-md-html cm-md-html-block' : 'cm-md-html cm-md-html-inline'
    withSourceRange(wrap, this.from, this.to)
    wrap.appendChild(sanitizeHTML(this.source))
    return wrap
  }
}

class TableBreakWidget extends HTMLWidget {
  toDOM(): HTMLElement {
    const wrap = super.toDOM()
    wrap.classList.add('cm-md-table-break')
    for (const side of ['before', 'after']) {
      const anchor = document.createElement('span')
      anchor.className = 'cm-md-table-caret-anchor'
      anchor.dataset.side = side
      anchor.setAttribute('aria-hidden', 'true')
      if (side === 'before') wrap.prepend(anchor)
      else wrap.append(anchor)
    }
    return wrap
  }
  get lineBreaks(): number { return 1 }
  coordsAt(dom: HTMLElement, pos: number): Rect | null {
    const anchor = dom.querySelector<HTMLElement>(`[data-side="${pos === 0 ? 'before' : 'after'}"]`)
    if (!anchor) return null
    const rect = anchor.getBoundingClientRect()
    return { left: rect.left, right: rect.left, top: rect.top, bottom: rect.bottom }
  }
  ignoreEvent(): boolean { return false }
}

function collectHTML(
  state: EditorState,
  ranges: DecorationRange[],
  front: Range | null,
  zones: ActiveZone[],
): void {
  // 成对的行内标签（`<span style="color:red">文字</span>`）一起处理：闭标签的起点记下来，
  // 轮到它时就跳过。否则两个标签各自成一个 widget，样式落在空标签上（#125）。
  const paired = new Set<number>()
  iterateContent(state, front, (node) => {
    const block = node.name === 'HTMLBlock'
    if (!block && node.name !== 'HTMLTag') return
    if (block) zones.push({ from: node.from, to: node.to, kind: 'block' })
    if (block ? isBlockActive(state, node.from, node.to) : isActiveLine(state, node.from)) return false
    if (!block) {
      if (paired.has(node.from)) return false
      const pair = inlinePair(state, node.from, node.to)
      if (pair) {
        paired.add(pair.closeFrom)
        ranges.push({ from: node.from, to: node.to, deco: hiddenOpening })
        ranges.push({ from: pair.closeFrom, to: pair.closeTo, deco: hiddenClosing })
        if (pair.closeFrom > node.to) {
          ranges.push({ from: node.to, to: pair.closeFrom, deco: Decoration.mark({ inlineFormat: true, attributes: { style: pair.style } }) })
        }
        return false
      }
    }
    let parent = node.node.parent
    while (parent && parent.name !== 'TableCell') parent = parent.parent
    // 格子里属性值中的 `|` 写成了 `\|` 才不分格，画之前按 GFM 还原（见 unescapeTablePipes）。
    const raw = state.doc.sliceString(node.from, node.to)
    const source = parent ? unescapeTablePipes(raw) : raw
    const widget = parent && /^<br\s*\/?\s*>$/i.test(source) ? TableBreakWidget : HTMLWidget
    ranges.push({
      from: node.from,
      to: node.to,
      deco: Decoration.replace({ widget: new widget(source, block, node.from, node.to) }),
    })
    return false
  })
}

/**
 * 同一行里能配上的一对行内标签，且开标签带可用的 style。
 * 只认 style：没有样式的 `<b>`、`<br>` 之类还是走原来的单标签路径。
 * 返回闭标签的位置和过滤后的 style（只含白名单属性）。
 */
function inlinePair(state: EditorState, from: number, to: number): { closeFrom: number; closeTo: number; style: string } | null {
  const open = /^<([a-zA-Z][a-zA-Z0-9-]*)((?:\s[^>]*)?)>$/.exec(state.doc.sliceString(from, to))
  if (!open) return null
  const styleAttr = /\sstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(open[2] ?? '')
  if (!styleAttr) return null
  const style = cleanStyle(styleAttr[1] ?? styleAttr[2] ?? '')
  if (!style) return null
  let limit = state.doc.lineAt(from).to
  for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(from, 1); node; node = node.parent) {
    if (node.name === 'TableCell') { limit = Math.min(limit, node.to); break }
    if (node.name === 'TableRow' || node.name === 'TableHeader' || node.name === 'Table') break
  }
  const rest = state.doc.sliceString(to, limit)
  const close = new RegExp(`</${open[1]}\\s*>`, 'i').exec(rest)
  if (!close) return null
  const closeFrom = to + close.index
  return { closeFrom, closeTo: closeFrom + close[0].length, style }
}

// ─── 代码块的复制按钮 ────────────────────────────────────────────────────────

/**
 * 代码块右上角的「复制」。
 *
 * 做成 widget 而不是事后往 DOM 里插一个按钮：CM6 会按自己的状态重建 DOM，
 * 手工插进去的节点随时会被抹掉（旧核心为此专门把按钮放在编辑器 DOM 之外，
 * 还得跟着滚动重新定位）。widget 由 CM6 自己管，位置、滚动、重建都不用操心。
 */
class CodeCopyWidget extends WidgetType {
  constructor(readonly code: string) {
    super()
  }

  eq(other: CodeCopyWidget): boolean {
    return other.code === this.code
  }

  toDOM(): HTMLElement {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'code-copy-btn'
    button.textContent = isChinese() ? '复制' : 'Copy'
    button.setAttribute('data-code', this.code)
    button.contentEditable = 'false'
    // CM 按 widget 根节点量行尾。只有按钮脱离文字流，空行内锚点留在最后一个字旁。
    const anchor = document.createElement('span')
    anchor.className = 'code-copy-anchor'
    anchor.append(button)
    return anchor
  }

  ignoreEvent(): boolean {
    // 让点击落到按钮自己身上，而不是被编辑器当成「放置光标」
    return false
  }
}

/** 围栏里的代码：去掉开头那一行（` ```lang `）与收尾那一行。 */
function codeInsideFence(state: EditorState, node: SyntaxNodeRef): string {
  const startLine = state.doc.lineAt(node.from).number
  const endLine = state.doc.lineAt(Math.max(node.from, node.to - 1)).number
  if (endLine - startLine < 2) return ''
  const lines: string[] = []
  for (let n = startLine + 1; n < endLine; n++) lines.push(state.doc.line(n).text)
  return lines.join('\n')
}

// ─── 图片 ────────────────────────────────────────────────────────────────────

function collectImages(state: EditorState, ranges: DecorationRange[], front: Range | null): void {
  const base = state.field(documentFileUrlField, false) ?? documentFileUrl
  iterateContent(state, front, (node) => {
    if (node.name !== 'Image') return
    // 光标在图片这一行就退回源码：改路径就是改文字
    if (isActiveRange(state, node.from, node.to)) return false
    const source = state.doc.sliceString(node.from, node.to)
    const parsed = parseImage(source)
    if (!parsed) return false
    ranges.push({
      from: node.from,
      to: node.to,
      deco: Decoration.replace({ widget: new ImageWidget(resolveImageSrc(parsed.src, base), parsed.alt, source, node.from, node.to) }),
    })
    return false
  })
}

// ─── 引用块与分隔线 ──────────────────────────────────────────────────────────

/**
 * 引用行的类和几何变量：嵌套层数决定竖线条数，所在列表决定竖线从哪一列画起。
 * 引用里块与块之间的留白也用这一份，竖线才不会在留白处断开或画错位置。
 */
export function quoteLineAttributes(state: EditorState, quote: SyntaxNode): { depth: number; className: string; style: string; path: number[]; spaceClass: string } {
  const path: number[] = []
  let owner: SyntaxNode | null = null
  let inside = 0
  for (let parent: SyntaxNode | null = quote; parent; parent = parent.parent) {
    if (parent.name === 'Blockquote') path.unshift(parent.from)
    if (parent.name === 'ListItem' && !owner) {
      owner = parent
      inside = path.length
    }
  }
  const mark = owner?.getChild('ListMark')
  const outside = path.length - inside
  const style = `--quote-extra: ${(path.length - 1) * 20}px`
  const inList = owner
    ? `; --outside-quote-extra: ${Math.max(0, outside - 1) * 20}px; --inside-quote-offset: ${outside * 20}px; --inside-quote-extra: ${(inside - 1) * 20}px`
    : ''
  return {
    spaceClass: owner && mark ? listClasses(state, owner, mark).continuationClass : '',
    depth: path.length,
    className: 'cm-md-blockquote' + (owner ? ' cm-md-quote-in-list' + (outside ? '' : ' cm-md-quote-only-in-list') : ''),
    style: style + inList,
    path,
  }
}

function collectBlocks(
  state: EditorState,
  ranges: DecorationRange[],
  front: Range | null,
  mathRanges: MathRange[],
  breaks: number[],
  mermaid: ReadonlySet<number>,
  tails: FenceTail[],
): void {
  // 引用块里有没有字，按块起点记一次：同一块里的每个空 `>` 行都要问，不能每次重切整块。
  const quoteHasText = new Map<number, boolean>()
  const quoteLines = new Map<number, { depth: number; deco: Decoration }>()
  const quoteEnds = new Map<number, number>()
  iterateContent(state, front, (node) => {
    switch (node.name) {
      case 'Blockquote': {
        // 语法节点的范围已包含本块的空引用行。相邻引用即使标记数量相同，也有独立归属。
        const { depth, className, style, path } = quoteLineAttributes(state, node.node)
        const entry = { depth, deco: Decoration.line({
          class: className,
          attributes: { 'data-quote-path': JSON.stringify(path), style },
        }) }
        const end = state.doc.lineAt(Math.max(node.from, node.to - 1)).number
        for (let n = state.doc.lineAt(node.from).number; n <= end; n++) {
          if ((quoteLines.get(n)?.depth ?? 0) < entry.depth) quoteLines.set(n, entry)
        }
        break
      }
      case 'HorizontalRule': {
        // 行装饰：`---` 本身要藏起来，横线靠行的上边框画。
        // （属性区里的 `---` 是 YAML 的分隔符，已被 iterateContent 挡在外面）
        const lineFrom = state.doc.lineAt(node.from).from
        breaks.push(lineFrom)
        ranges.push({ from: lineFrom, to: lineFrom, deco: BLOCK('cm-md-hr') })
        if (!isActiveLine(state, node.from)) {
          ranges.push({ from: node.from, to: node.to, deco: hiddenClosing })
        }
        break
      }
      case 'ListMark': {
        if (!hasListSpace(state, node.to)) break
        const line = state.doc.lineAt(node.from)
        const quoteLen = QUOTE_PREFIX_RE.exec(state.doc.sliceString(line.from, node.from))?.[0].length ?? 0
        // 同一行里只渲染行首第一个列表标记：CommonMark 会把 `- - ` 解析成两层嵌套 ListMark，
        // 导致同一行并排出现两个圆点（`• •`）。第二个起当普通正文字符保留。
        const beforeMark = state.doc.sliceString(line.from + quoteLen, node.from)
        if (/[^ \t]/.test(beforeMark)) break
        // 缩进只由一处分派：样式表按层级给左内边距（cm-md-li-N），所以源码里那几个
        // 空格在渲染模式下要藏起来。留着的话，排版是「CSS 缩进 + 源码空格」两份叠在
        // 一起：实测二级 56px、三级 88px，比旧引擎（每层 24px）多出三成，越深越夸张
        // （2026-11-07 橘子：「我不喜欢列表缩进那么多的排版…tab 之后，也太多了」）。
        // 引用里的列表跳过行首 `> `，那一段归 QuoteMark 自己藏，避免两份 replace 撞区间。
        const hideFrom = line.from + quoteLen
        if (node.from > hideFrom) ranges.push({ from: hideFrom, to: node.from, deco: hideLinePrefix })
        const raw = state.doc.sliceString(node.from, node.to).trim()
        // 待办项的圆点要去掉：它已经有复选框了，两个标记并排就是「• ☐ 文案」。
        const after = state.doc.sliceString(node.to, node.to + 4)
        if (/^ +\[[ xX]\]/.test(after)) {
          hideMarker(state, node.from, node.to, ranges, isActiveLine(state, node.from), true)
          break
        }
        // `-` / `*` / `+` 画成真的圆点；`1.` 这种照原样显示，序号就是文件里的字。
        // 标记连同后面的空格放进固定宽度的槽，正文起点不随标记字形变。
        if (/^[-*+]$/.test(raw) && !isActiveLine(state, node.from)) {
          ranges.push({
            from: node.from,
            to: node.to + 1,
            deco: Decoration.replace({ widget: new ListBulletWidget(), linePrefix: true }),
          })
        } else {
          pushOrderedMarker(ranges, node.from, node.to, node.to + 1)
        }
        break
      }
      // 列表项：整行加类，类名里带上嵌套层级，CSS 据此缩进。
      // CM6 没有 ul/ol/li 元素，缩进只能自己算；层级来自语法的嵌套深度。
      case 'ListItem': {
        pushListItemLines(state, node.node, ranges)
        break
      }
      // CommonMark 规定空列表项（如紧跟普通段落下方刚敲完 `1. ` 或 `- ` 尚未打字）
      // 不能打断段落，因此语法树会把它归进 Paragraph，导致敲完空格不出列表格式、
      // 非得打字才出来。这里仅对顶层 Paragraph 里的空列表项立即补渲染，绝不误伤
      // 普通折行里的 `2026. 敬请期待`、跨行行内代码、块公式或 ListItem 续行。
      case 'Paragraph': {
        if (node.node.parent?.name === 'ListItem') break
        const tree = syntaxTree(state)
        const startLine = state.doc.lineAt(node.from).number
        const endLine = state.doc.lineAt(Math.max(node.from, node.to - 1)).number
        for (let n = startLine; n <= endLine; n++) {
          const line = state.doc.line(n)
          const parsed = parseListLine(line.text)
          if (!parsed || !parsed.isEmpty || parsed.box) continue
          const markFrom = line.from + parsed.markerStart
          // 只处理纯段落文本里的空列表行，排除已识别的 ListMark、跨行行内代码/HTML 及数学公式
          const inner = tree.resolveInner(markFrom, 1)
          if (inner.name !== 'Paragraph') continue
          if (mathRanges.some((m) => markFrom >= m.from && markFrom < m.to)) continue
          const lineClass = parsed.kind === 'ordered'
            ? ['cm-md-li cm-md-li-0 cm-md-li-start cm-md-li-ordered', orderedDigitClass(parsed.digits.length)].filter(Boolean).join(' ')
            : 'cm-md-li cm-md-li-0 cm-md-li-start cm-md-li-unordered'
          ranges.push({ from: line.from, to: line.from, deco: Decoration.line({ class: lineClass }) })
          const hideFrom = line.from + parsed.quoteLen
          if (markFrom > hideFrom) ranges.push({ from: hideFrom, to: markFrom, deco: hideLinePrefix })
          const slotTo = line.from + parsed.spaceEnd
          if (parsed.kind === 'bullet' && !isActiveLine(state, markFrom)) {
            ranges.push({ from: markFrom, to: slotTo, deco: Decoration.replace({ widget: new ListBulletWidget(), linePrefix: true }) })
          } else {
            pushOrderedMarker(ranges, markFrom, line.from + parsed.markerEnd, slotTo)
          }
        }
        break
      }
      case 'CodeBlock':
      case 'FencedCode': {
        const fenced = node.name === 'FencedCode'
        if (!fenced && isEmptyListCode(state.doc, node.node)) return false
        const closing = fenced ? closingFence(state, node.node) : null
        // 开头行仍在编辑：只收起换行和收尾行，保留开头原文与外层容器。
        if (closing?.draft) {
          tails.push(closing)
          ranges.push({ from: closing.codeEnd, to: closing.fenceEnd, deco: Decoration.replace({ fenceTail: true }) })
          return false
        }
        // 右上角的复制按钮挂在第一行（围栏那一行）末尾，鼠标悬停代码块时才显形。
        // 导出态不加：导出的是一篇文档，不是编辑器此刻的样子。
        const code = !fenced || exportingCleanly(state) ? '' : codeInsideFence(state, node)
        if (code !== '') {
          ranges.push({
            from: state.doc.lineAt(node.from).to,
            to: state.doc.lineAt(node.from).to,
            deco: Decoration.widget({ widget: new CodeCopyWidget(code), side: 1 }),
          })
        }
        const startLine = state.doc.lineAt(node.from)
        // 整块换成图表时没有代码行，收尾围栏跟着整块一起替换。
        const tail = closing && !mermaid.has(node.from) ? closing : null
        const hidden = tail && !typingFence(state, tail) ? tail : null
        if (hidden) tails.push(hidden)
        // 收尾围栏收起后，代码块在最后一行代码处结束；空代码块留着那一行当输入位置。
        const endLine = hidden && !hidden.empty
          ? state.doc.lineAt(hidden.codeEnd)
          : state.doc.lineAt(Math.max(node.from, node.to - 1))
        if (hidden && !hidden.empty) {
          ranges.push({ from: hidden.codeEnd, to: hidden.fenceEnd, deco: Decoration.replace({ fenceTail: true }) })
        }
        // 每一行都加底色，首行与末行额外加圆角，拼出一个代码块的外形
        for (let n = startLine.number; n <= endLine.number; n++) {
          const lineFrom = state.doc.line(n).from
          const cls = [
            'cm-md-codeblock',
            n === startLine.number ? 'cm-md-codeblock-first' : '',
            n === endLine.number ? 'cm-md-codeblock-last' : '',
          ].filter(Boolean).join(' ')
          const fence = fenced && n === startLine.number ? 'open'
            : closing && lineFrom === state.doc.lineAt(closing.fenceStart).from ? 'close' : ''
          ranges.push({ from: lineFrom, to: lineFrom, deco: Decoration.line({
            class: cls,
            attributes: { 'data-code-block': String(node.from), 'data-code-fence': fence },
          }) })
        }
        break
      }
      case 'CodeText': {
        if (node.node.parent?.name !== 'CodeBlock') break
        const line = state.doc.lineAt(node.from)
        const from = quoteEnds.get(line.number) ?? line.from
        if (from < node.from && /^[ \t]+$/.test(state.sliceDoc(from, node.from))) {
          ranges.push({ from, to: node.from, deco: hideLinePrefix })
        }
        break
      }
      case 'QuoteMark': {
        // 有内容的引用隐藏标记。空的外层引用保留起笔提示，
        // 已用空格确认或接在空引用分隔后的空子引用则只画引用线。
        const line = state.doc.lineAt(node.to)
        const rest = state.doc.sliceString(node.to, line.to)
        const quote = node.node.parent
        let emptyQuote = false
        if (rest.trim() === '' && quote?.name === 'Blockquote') {
          let known = quoteHasText.get(quote.from)
          if (known === undefined) {
            known = /[^>\s]/.test(state.doc.sliceString(quote.from, quote.to))
            quoteHasText.set(quote.from, known)
          }
          emptyQuote = !known
          if (emptyQuote && (rest.length > 0 || (line.number > 1 && /^[ \t]*(?:>[ \t]*)+$/.test(state.doc.line(line.number - 1).text)))) {
            for (let parent = quote.parent; parent; parent = parent.parent) {
              if (parent.name !== 'Blockquote') continue
              emptyQuote = false
              break
            }
          }
        }
        if (emptyQuote || isActiveLine(state, node.from)) {
          ranges.push({ from: node.from, to: node.to, deco: MARK({ class: 'cm-md-quotemark' }) })
        } else {
          const previous = quoteEnds.get(line.number) ?? line.from
          if (previous > node.from) break
          const from = /^[ \t]*$/.test(state.sliceDoc(previous, node.from)) ? previous : node.from
          const guard = /^[ \t]*\u200b/.exec(rest)?.[0]
          const guardEnd = node.to + (guard?.length ?? 0)
          const to = guard && syntaxTree(state).resolveInner(guardEnd - 1, 1).name === 'Paragraph'
            ? guardEnd : /^[ \t]/.test(rest) ? node.to + 1 : node.to
          quoteEnds.set(line.number, to)
          ranges.push({ from, to, deco: hideLinePrefix })
        }
        break
      }
      default:
        break
    }
  })
  for (const [number, { deco }] of quoteLines) {
    const from = state.doc.line(number).from
    ranges.push({ from, to: from, deco })
  }
}

// ─── 标题与行内格式 ──────────────────────────────────────────────────────────
//
// 节点名以实际语法树为准（用 node_modules/.cache/domcheck 验过，见 scripts/tmp-domcheck.mjs）：
//   ATXHeading1..6   标题
//   EmphasisMark     `*` 与 `**` 都用这个名字，没有单独的 StrongEmphasisMark
//   StrikethroughMark `~~`
//   CodeMark         行内代码的反引号
//   InlineCode       行内代码本体
//   URL              链接地址
/**
 * 裸链接（GFM autolink）的终点：中日韩文字与全角标点。
 *
 * 解析器只把空白当断点，所以中文冒号、句号后面的话会被一起吞进 URL，整段染成链接色。
 * 链接该在文字出现的地方结束。
 */
const URL_STOP = /[\u2E80-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u3000-\u303F\uFF00-\uFFEF]/

function collectInline(state: EditorState, ranges: DecorationRange[], front: Range | null, mermaid: ReadonlySet<number>): void {
  iterateContent(state, front, (node) => {
      const from = node.from
      const to = node.to
      const active = isActiveLine(state, from)

      switch (node.name) {
        case 'Escape':
          if (state.sliceDoc(from, to) === '\\>') ranges.push({ from, to: from + 1, deco: hiddenOpening })
          break
        case 'ATXHeading1':
        case 'ATXHeading2':
        case 'ATXHeading3':
        case 'ATXHeading4':
        case 'ATXHeading5':
        case 'ATXHeading6': {
          // 行装饰：标题的字号属于整行，加在行上才撑得住行高
          // 只认「# + 空格」。CommonMark 把孤零零一个 `#` 也算成空标题，于是刚打出一个
          // `#`、空格还没落下，整行就先变成标题、`#` 还被藏起来：看起来像字打丢了，
          // 接着打字母又退回普通段落，一亮一灭（2026-11-07 报的「我还没点空格呢」）。
          // Typora 与 Obsidian 都是等空格出现才开始当标题。
          const head = state.doc.sliceString(from, state.doc.lineAt(from).to)
          if (!/^#{1,6}[ \t]/.test(head)) return false
          pushBlockLines(state, from, to, `cm-md-${node.name.toLowerCase()}`, ranges)
          break
        }
        case 'FencedCode':
          if (closingFence(state, node.node)?.draft) return false
          break
        case 'EmphasisMark':
        case 'StrikethroughMark':
        case 'CodeMark': {
          const fence = node.node.parent
          // 整块 Mermaid 替换与围栏空替换同起点时，增量更新会只留下空块。
          if (node.name === 'CodeMark' && fence?.name === 'FencedCode' && mermaid.has(fence.from)) break
          // 正在亲手敲的收尾围栏照常显示；其余收尾围栏由代码块整行收起或留作空行。
          const typed = node.name === 'CodeMark' && fence?.name === 'FencedCode' && typingClosingMark(state, fence, from)
          // 行内标记取外侧。开头围栏停在语言名前，收尾的落点由 fenceTail 统一处理。
          let edge = from === fence?.from ? hiddenOpening : hiddenClosing
          if (fence?.name === 'FencedCode') edge = from === fence.from ? hiddenClosing : Decoration.replace({})
          ranges.push({ from, to, deco: active || typed ? MARK({ class: 'cm-md-marker' }) : edge })
          break
        }
        case 'CodeInfo': {
          // 围栏上的语言名（```js 里的 js）。压淡，让它读起来是标注而不是代码。
          ranges.push({ from, to, deco: MARK({ class: 'cm-md-codeinfo' }) })
          break
        }
        case 'HeaderMark': {
          // 仅隐藏 ATX 标题（`# `）标记；防止任何残留的非 ATX HeaderMark 误藏正文字符。
          if (!node.node.parent?.name.startsWith('ATXHeading')) break
          // 标题的 `#` 连同后面那个空格一起藏，否则标题会比正文右移一个字
          hideMarker(state, from, to, ranges, active)
          break
        }
        case 'InlineCode': {
          ranges.push({ from, to, deco: MARK({ inlineFormat: true, class: 'cm-md-inlinecode' }) })
          break
        }
        case 'StrongEmphasis': {
          ranges.push({ from, to, deco: MARK({ inlineFormat: true, class: 'cm-md-strong' }) })
          break
        }
        case 'Emphasis': {
          ranges.push({ from, to, deco: MARK({ inlineFormat: true, class: 'cm-md-em' }) })
          break
        }
        case 'Strikethrough': {
          ranges.push({ from, to, deco: MARK({ inlineFormat: true, class: 'cm-md-strike' }) })
          break
        }
        case 'URL': {
          // 解析器只把空白当断点，`https://example.com/a：后面还有` 整段都会被当成 URL。
          // 一打中文冒号，后半行就染成链接色、格式看着像丢了（2026-11-07 报的「点冒号
          // 的时候，后面的格式就丢了」）。Typora 与 Obsidian 都停在中文和全角标点处，
          // 所以这里把链接切到第一个中日韩字符或全角标点之前。
          const raw = state.doc.sliceString(from, to)
          const stop = raw.search(URL_STOP)
          const end = stop < 0 ? to : from + stop
          if (end > from) ranges.push({ from, to: end, deco: MARK({ class: 'cm-md-url' }) })
          break
        }
        default:
          break
    }
  })
}

// ─── 分页 ────────────────────────────────────────────────────────────────────
//
// 一个 `---` 就是一页，这是放映与导出幻灯片 PDF 共用的切法（2026-09-26 定）。
//
// 页码写成行装饰的类名（`cm-md-page-N`），而不是让放映层去数 DOM 的第几个孩子：
// CM6 会往正文里插 gap 元素，序号对不上；而 `---` 在代码块里不是 HorizontalRule，
// 用语法树判断也就不会把代码块里的分隔线当成分页。
// 每页的第一行额外带 `cm-md-page-start` 供放映定位。打印以保留下来的首个块为准。
export const PAGE_CLASS_PREFIX = 'cm-md-page-'
export const PAGE_START_CLASS = 'cm-md-page-start'

function collectPages(text: string, ranges: DecorationRange[], breaks: number[]): void {
  // 与块装饰共用分隔线位置。按 LF 遍历原文，保留末尾空行，每页只建两种行装饰。
  let page = 0
  let lineFrom = 0
  let regular = BLOCK(PAGE_CLASS_PREFIX + page)
  let startsPage = true
  for (;;) {
    const deco = startsPage ? BLOCK(PAGE_CLASS_PREFIX + page + ' ' + PAGE_START_CLASS) : regular
    ranges.push({ from: lineFrom, to: lineFrom, deco })
    const end = text.indexOf('\n', lineFrom)
    if (end < 0) break
    startsPage = breaks[page] === lineFrom
    if (startsPage) regular = BLOCK(PAGE_CLASS_PREFIX + ++page)
    lineFrom = end + 1
  }
}

// ─── 大纲跳转的落点高亮 ──────────────────────────────────────────────────────
//
// 用一个 effect 驱动，不再靠「派发一个空选区事务」去逼装饰重算：
// 装饰现在住在 StateField 里，只在文档或选区真的变了时才重算，空事务不会触发它。

export const headingFlashEffect = StateEffect.define<{ from: number; to: number } | null>()

/** 当前的落点高亮区间。effect 与重算共享这一份真相。 */
let currentFlash: { from: number; to: number } | null = null

// ─── 组装 ────────────────────────────────────────────────────────────────────

interface ActiveZone {
  from: number
  to: number
  kind: 'frontmatter' | 'block' | 'inline'
}

const zonesByDeco = new WeakMap<DecorationSet, ActiveZone[]>()

/** 选区当前落进了哪些需要展开源码的块。没变就不必在拖选时重算整篇装饰（#201）。 */
function activeZonesKey(state: EditorState, zones: readonly ActiveZone[]): string {
  if (zones.length === 0) return ''
  const main = state.selection.main
  const parts: string[] = []
  for (let i = 0; i < zones.length; i++) {
    const z = zones[i]
    if (z.kind === 'frontmatter') {
      const hit = state.selection.ranges.some((r) => r.empty && r.head >= z.from && r.head <= z.to)
      if (hit) parts.push(`f:${z.from}:${z.to}`)
    } else if (z.kind === 'inline') {
      // 与 isInlineMathActive 同一判据：任一选区严格落在公式内部
      if (state.selection.ranges.some((r) => r.from > z.from && r.to < z.to)) parts.push(`i:${z.from}:${z.to}`)
    } else if (main.from >= z.from && main.to <= z.to) {
      parts.push(`b:${z.from}:${z.to}`)
    }
  }
  return parts.join('|')
}

function buildDecorations(state: EditorState, flash: { from: number; to: number } | null): DecorationSet {
  const ranges: DecorationRange[] = []
  const zones: ActiveZone[] = []
  const text = state.doc.toString()
  const needsScan = /[$\\]|==/.test(text)
  const tree = syntaxTree(state)
  const excluded = needsScan ? mergedExclusions(excludedRanges(text, tree)) : []
  // 属性区的区间要算一次、多处用：压淡它、把它里面的 YAML 排出 markdown 排版、
  // 不让它的 `---` 被当成分页。
  const front = frontmatterRange(text)
  const tableBounds = needsScan && text.includes('|') ? collectTableBounds(tree, front) : { tables: [], cells: [] }

  if (flash && flash.to <= state.doc.length) {
    ranges.push({ from: flash.from, to: flash.to, deco: MARK({ class: 'cm-md-jump-flash' }) })
  }

  const mathRanges = /[$\\]/.test(text) ? scanDocumentMath(text, excluded, tableBounds.tables, tableBounds.cells) : []
  const mermaid = text.includes('mermaid') ? collectMermaid(state, ranges, front, zones) : new Set<number>()
  const tails: FenceTail[] = []
  const breaks: number[] = []
  collectBlocks(state, ranges, front, mathRanges, breaks, mermaid, tails)
  const brackets = text.includes('[')
  if (brackets) collectLinks(state, ranges, front)
  if (brackets && text.includes('[^')) collectFootnotes(state, text, ranges, front)
  if (text.includes('<')) collectHTML(state, ranges, front, zones)
  if (brackets && text.includes('![')) collectImages(state, ranges, front)
  collectPages(text, ranges, breaks)
  collectInline(state, ranges, front, mermaid)
  collectFrontmatter(state, ranges, front, zones)
  if (brackets) collectTaskItems(state, ranges, front)
  collectHighlight(state, text, ranges, excluded, tableBounds.tables, tableBounds.cells)
  // 公式放最后：它覆盖区间，其它装饰不该插进它里面
  collectMath(state, mathRanges, ranges, zones)

  // 排序键必须带上 startSide：RangeSetBuilder 只接受按 (from, startSide) 递增的顺序，
  // 原来只按 (from, to) 排，同一段区间上挂了两种装饰时就翻车。
  //
  // 真事（#157）：`[![图](pic.png)](https://…)` 这种「链接里只包一张图」的写法，链接
  // mark（startSide 5e8）和图片 widget（startSide 5e8 - 1）盖的是**同一段区间**，(from, to)
  // 完全相等，先后全看数组原来的顺序。mark 排在前面就抛
  // 「Ranges must be added sorted by `from` position and `startSide`」，整个装饰层作废，
  // 表现是文件打开了但正文空白。
  ranges.sort((a, b) => a.from - b.from || a.deco.startSide - b.deco.startSide || a.to - b.to)
  const builder = new RangeSetBuilder<Decoration>()
  // 收起的收尾行里原有的行样式、容器前缀和围栏标记都不再画出来，只留整段替换。
  const collapsed = tails.filter((tail) => !tail.empty || tail.draft)
  let next = 0
  for (const r of ranges) {
    while (next < collapsed.length && collapsed[next].fenceEnd < r.from) next++
    const tail = collapsed[next]
    if (tail && r.from > tail.codeEnd && r.to <= tail.fenceEnd && !r.deco.spec.fenceTail) continue
    builder.add(r.from, r.to, r.deco)
  }
  const deco = builder.finish()
  zonesByDeco.set(deco, zones)
  tailsByDeco.set(deco, tails)
  return deco
}

const tailsByDeco = new WeakMap<DecorationSet, FenceTail[]>()
const tailAtoms = new WeakMap<DecorationSet, RangeSet<Decoration>>()

/** 渲染时收起或留作空行的收尾围栏，按位置排好。 */
export function hiddenFenceTails(state: EditorState): readonly FenceTail[] {
  const deco = state.field(livePreviewField, false)
  return deco ? tailsByDeco.get(deco) ?? [] : []
}

/** pos 落在哪个收尾围栏的隐藏区间里（含两端），没有返回 null。 */
export function hiddenFenceTailAt(state: EditorState, pos: number): FenceTail | null {
  const tails = hiddenFenceTails(state)
  // 按 codeEnd 二分：取最后一个 codeEnd <= pos 的收尾围栏。
  let low = 0, high = tails.length
  while (low < high) {
    const mid = (low + high) >> 1
    if (tails[mid].codeEnd <= pos) low = mid + 1
    else high = mid
  }
  const tail = tails[low - 1]
  return tail && pos <= tail.atomEnd ? tail : null
}

/**
 * 装饰层。
 *
 * 文档变化、解析推进、导出开关切换时重算；单纯移动光标或拖选文字时，只有跨进/跨出
 * 块级替换区（表格、图、块公式、HTML 块、属性区）才重算，避免大文档拖选卡死（#201）。
 */
const inlineWidgetAtoms = new WeakMap<DecorationSet, DecorationSet>()

export const livePreviewField = StateField.define<DecorationSet>({
  create: (state) => buildDecorations(state, null),
  update(deco, tr) {
    const flash = tr.effects.find((effect) => effect.is(headingFlashEffect))
    const flashValue = flash ? (flash.value as { from: number; to: number } | null) : currentFlash
    if (flash) currentFlash = flashValue
    const parsed = tr.effects.some((effect) => effect.is(decorationsRefreshEffect))
    // 文档换了个文件，图片的相对路径要按新的基准重新解析
    const rebased = tr.effects.some((effect) => effect.is(setDocumentFileUrlEffect))
    const clean = tr.state.field(cleanExportField, false) ?? false
    const wasClean = tr.startState.field(cleanExportField, false) ?? false
    if (!tr.docChanged && !flash && !parsed && !rebased && clean === wasClean) {
      if (!tr.selection) return deco
      const zones = zonesByDeco.get(deco) ?? []
      if (activeZonesKey(tr.state, zones) === activeZonesKey(tr.startState, zones)
        && typingFenceKey(tr.state) === typingFenceKey(tr.startState)) {
        return deco
      }
    }
    return buildDecorations(tr.state, flashValue)
  },
  provide: (field) => [EditorView.decorations.from(field), EditorView.atomicRanges.of(view => {
    const decorations = view.state.field(field)
    let atoms = inlineWidgetAtoms.get(decorations)
    if (!atoms) {
      // 整体显示的行内对象只有左右两个边界。进块展开源码的组件保留自己的导航。
      atoms = decorations.update({ filter: (_from, _to, value) => {
        const widget = value.spec.widget
        return widget instanceof ImageWidget || widget instanceof FootnoteRefWidget
          || (widget instanceof HTMLWidget && !widget.block)
      } })
      inlineWidgetAtoms.set(decorations, atoms)
    }
    return atoms
  }), EditorView.atomicRanges.of(view => {
    const decorations = view.state.field(field)
    let atoms = tailAtoms.get(decorations)
    if (!atoms) {
      atoms = RangeSet.of((tailsByDeco.get(decorations) ?? []).map((tail) =>
        fenceTailAtom.range(tail.codeEnd, tail.atomEnd)), true)
      tailAtoms.set(decorations, atoms)
    }
    return atoms
  })],
})

// 只当原子区间的区间值用，不参与绘制。
const fenceTailAtom = Decoration.mark({})

/** 只查这一行已有的装饰。没有画成结构的标记（例如代码块里的 >）仍可编辑。 */
export function renderedLinePrefix(state: EditorState, line: Line): number {
  let end = line.from
  state.field(livePreviewField, false)?.between(line.from, line.to, (from, to, value) => {
    if (!value.spec.linePrefix || from < line.from || to > line.to) return
    // 标记之间多出的空格由 Markdown 解析为分隔，仍属于同一行首结构。
    if (from <= end || /^[ \t]*$/.test(state.sliceDoc(end, from))) end = Math.max(end, to)
  })
  const parsed = end > line.from ? parseListLine(line.text) : null
  return parsed && end > line.from + parsed.markerStart ? Math.max(end, line.from + parsed.bodyStart) : end
}

// 原子区间只跳过内部，仍会在两端各停一次。对完全不可见的语法，先越过
// 出发点贴着的标记，再交给 CM 走一个字素或词组。只查两端，兼容嵌套标记。
function markerEdge(state: EditorState, pos: number, direction: number, canonical = false): number {
  const decorations = state.field(livePreviewField)
  for (;;) {
    let next = pos
    decorations.between(pos, pos, (from, to, value) => {
      const edge = value.spec.hiddenEdge
      if (!edge || (canonical && edge !== direction)) return
      if (direction > 0 && to > next) next = to
      if (direction < 0 && from < next) next = from
    })
    if (next === pos) return pos
    pos = next
  }
}

// 被隐藏标记包住的 RTL 文字：视觉左端对应源码末端。直接把这个末端归到
// 闭标记之后会跳回视觉右端，下一次左移又进入同一个词。选区在词内按逻辑端点保存。
function rtlMovement(view: EditorView, range: SelectionRange, dir: 1 | -1, extend: boolean, word: boolean,
  start: number): SelectionRange | null {
  const { state } = view
  const line = state.doc.lineAt(range.head)
  const span = view.bidiSpans(line).find(s => s.dir === Direction.RTL
    && line.from + s.from <= Math.max(range.head, start) && line.from + s.to >= Math.min(range.head, start))
  if (!span) return null
  const left = line.from + span.to, right = line.from + span.from
  const before = markerEdge(state, right, -1, true), after = markerEdge(state, left, 1, true)
  if (before === right || after === left) return null
  const entry = dir > 0 ? left : right, exit = dir > 0 ? right : left
  const outside = dir > 0 ? after : before
  // 从外侧反选回整个词时，回到词内的锚点，避免只选中一侧定界符。
  const entering = start !== range.head && (range.empty || range.anchor === outside)
  const pos = entering ? entry : range.head
  if (pos === exit && !range.empty) {
    const cursor = EditorSelection.cursor(outside, dir)
    const next = word ? view.moveByGroup(cursor, dir > 0) : view.moveByChar(cursor, dir > 0)
    const anchor = range.anchor === entry ? (dir > 0 ? before : after) : range.anchor
    return EditorSelection.range(anchor, next.head)
  }
  if (pos < right || pos > left || pos === exit) return null
  const cursor = EditorSelection.cursor(pos, -dir, span.level)
  const moved = word ? view.moveByGroup(cursor, dir > 0) : view.moveByChar(cursor, dir > 0)
  const anchor = entering && !range.empty ? exit : range.empty ? pos : range.anchor
  const head = moved.head === left ? exit : moved.head
  if (extend && anchor !== head) return EditorSelection.range(anchor, head, undefined, span.level, dir)
  return head === exit ? EditorSelection.cursor(outside, dir) : moved
}

function horizontalRange(view: EditorView, range: SelectionRange, dir: 1 | -1, extend: boolean, word: boolean): SelectionRange | null {
  const { state } = view
  if (!range.empty && !extend) return null
  let start = markerEdge(state, range.head, dir)
  const rtl = rtlMovement(view, range, dir, extend, word, start)
  if (rtl) return rtl
  // 容器前缀和围栏可能相接，左移从整段结构之前出发。
  if (dir < 0 && (extend || start !== range.head)) {
    const line = state.doc.lineAt(start)
    if (start <= renderedLinePrefix(state, line)) start = line.from
  }
  // 开头行编辑态会收起整个空块。向右进入它的输入行，与从输入行按左对称。
  const tail = dir > 0 ? hiddenFenceTailAt(state, start) : null
  const enterEmpty = tail?.draft && start === tail.codeEnd
  if (!extend && !enterEmpty && start === range.head) return null
  const cursor = start === range.head ? range : EditorSelection.cursor(start)
  const moved = word ? view.moveByGroup(cursor, dir > 0) : view.moveByChar(cursor, dir > 0)
  let head = enterEmpty ? tail.fenceStart : moved.head
  if (extend && dir > 0) head = Math.max(head, renderedLinePrefix(state, state.doc.lineAt(head)))
  if (start === range.head && head === moved.head) return null
  return extend ? EditorSelection.range(range.empty ? start : range.anchor, head) : EditorSelection.cursor(head, -dir)
}

function horizontal(view: EditorView, dir: 1 | -1, extend: boolean, word: boolean): boolean {
  if (view.composing) return false
  const { ranges, mainIndex } = view.state.selection
  const targets = ranges.map(range => horizontalRange(view, range, dir, extend, word))
  if (ranges.length === 1 && !targets[0]) return false
  const selection = EditorSelection.create(ranges.map((range, i) => {
    if (targets[i]) return targets[i]
    if (!extend && !range.empty) return EditorSelection.cursor(dir > 0 ? range.to : range.from)
    const next = word ? view.moveByGroup(range, dir > 0) : view.moveByChar(range, dir > 0)
    return extend ? EditorSelection.range(range.anchor, next.head) : next
  }), mainIndex)
  view.dispatch({ selection, scrollIntoView: true, userEvent: ranges.length > 1 ? 'select.horizontal' : 'select' })
  return true
}

const horizontalNavigation = Prec.high(keymap.of(([1, -1] as const).flatMap(dir =>
  [false, true].map(word => ({
    key: (word ? 'Mod-' : '') + (dir > 0 ? 'ArrowRight' : 'ArrowLeft'),
    mac: (word ? 'Alt-' : '') + (dir > 0 ? 'ArrowRight' : 'ArrowLeft'),
    run: (view: EditorView) => horizontal(view, dir, false, word),
    shift: (view: EditorView) => horizontal(view, dir, true, word),
  })),
)))

const renderedPrefixAtoms = EditorView.atomicRanges.of(view => {
  const ranges = []
  let lastLine = 0
  for (const { from, to } of view.visibleRanges) {
    const endLine = view.state.doc.lineAt(to).number
    for (let n = Math.max(lastLine + 1, view.state.doc.lineAt(from).number); n <= endLine; n++) {
      const line = view.state.doc.line(n)
      const end = renderedLinePrefix(view.state, line)
      if (end > line.from) ranges.push(hideLinePrefix.range(line.from, end))
    }
    lastLine = endLine
  }
  return RangeSet.of(ranges)
})

// 拖选的两端可能分别贴在定界符内外。选中同一段格式里的文字时，不能只带走
// 一侧标记。整段连同两侧一起选中、跨格式和跨段选择仍保留原始区间。
function pointerTextRange(state: EditorState, range: SelectionRange): SelectionRange {
  const decorations = state.field(livePreviewField)
  let from = range.from, to = range.to
  decorations.between(from, from, (a, b, value) => {
    if (value.spec.hiddenEdge === -1 && a <= from) from = Math.max(from, b)
  })
  decorations.between(to, to, (a, b, value) => {
    if (value.spec.hiddenEdge === 1 && b >= to) to = Math.min(to, a)
  })
  if (from >= to || (from === range.from) === (to === range.to)) return range
  let inside = false
  decorations.between(from, from, (a, b, value) => {
    if (value.spec.inlineFormat && a <= from && b >= to) inside = true
  })
  if (!inside) return range
  return range.anchor < range.head ? EditorSelection.range(from, to) : EditorSelection.range(to, from)
}

// 原子区间不含换行：鼠标即使吸到较近的左端，也仍然在所点的那一行。
const renderedSelection = EditorState.transactionFilter.of(tr => {
  if (tr.docChanged || !tr.selection || !tr.isUserEvent('select')) return tr
  const selection = tr.selection
  let changed = false
  const ranges = selection.ranges.map(range => {
    if (!range.empty) {
      if (!tr.isUserEvent('select.pointer')) return range
      const text = pointerTextRange(tr.state, range)
      if (text !== range) changed = true
      return text
    }
    // 进入块时可能刚从图表变回源码，或展开了空围栏。以落点处的新装饰为准。
    const end = renderedLinePrefix(tr.state, tr.state.doc.lineAt(range.head))
    let head = Math.max(end, range.head)
    // CM 横向移动给光标带上贴边方向。多光标只归并方向键命令产生的落点。
    // 其他命令也会派发 select（如 Delete 保留下一块并定位），没有方向时尊重指定偏移。
    if (tr.isUserEvent('select.horizontal') || (selection.ranges.length === 1 && tr.startState.selection.ranges.length === 1
      && tr.annotation(Transaction.userEvent) === 'select'
      && range.assoc !== 0 && range.goalColumn === undefined)) {
      head = markerEdge(tr.state, head, -1, true)
      head = markerEdge(tr.state, head, 1, true)
    }
    if (head === range.head) return range
    changed = true
    return relocateCursor(range, head, head > range.head ? 1 : -1)
  })
  return changed ? [tr, { sequential: true, selection: EditorSelection.create(ranges, selection.mainIndex) }] : tr
})

/** 解析往前推进之后，请重算一次装饰。 */
export const decorationsRefreshEffect = StateEffect.define<null>()

/**
 * 装饰是从语法树上读出来的，而语法树是**按视口惰性解析**的：长文档刚打开时，
 * 树只覆盖开头一段。用户滚到没解析过的地方，CM6 会照常把那几行渲染出来，但那时
 * 装饰里根本没有它们，于是屏幕上显示的是原始源码（`- **加粗**` 这种），
 * 要等下一次重算（点一下、敲一下）才恢复正常。
 *
 * 所以这里盯着视口：树没铺到视口末尾就推一把解析，解析推进了就请装饰重算一次。
 * `forceParsing` 自己会在树变了之后派发一次空事务，于是这个插件会被再叫一次，
 * 那时再重算，滚动到哪儿就渲染到哪儿。
 *
 * 两件事都推到 `setTimeout` 里做：**update 进行中不允许 dispatch**，就地派发会让
 * 插件直接崩掉（`Calls to EditorView.update are not allowed while an update is in progress`）。
 */
const parseRefresh = ViewPlugin.fromClass(class {
  private parsed: number
  private pending = false
  private attempts = 0
  constructor(view: EditorView) {
    this.parsed = syntaxTree(view.state).length
  }
  update(update: ViewUpdate) {
    const tree = syntaxTree(update.state)
    // 先把旧终点放到新文档坐标里：输入增加的长度不是后台解析推进。
    // 终点被替换时已没有可比较的位置，必须刷新，不能把插入区末尾当旧终点而漏掉新树。
    const parsed = update.changes.mapPos(this.parsed, 1, MapMode.TrackDel)
    const grew = parsed === null || tree.length > parsed
    this.parsed = tree.length
    const viewportEnd = update.view.viewport.to
    if (tree.length >= viewportEnd) {
      this.attempts = 0
      if (grew) this.later(update.view, null)
      return
    }
    this.later(update.view, viewportEnd)
  }
  private later(view: EditorView, parseTo: number | null, delay = 0) {
    if (this.pending) return
    this.pending = true
    setTimeout(() => {
      this.pending = false
      if (!view.dom.isConnected) return
      // 中文输入法正在组字：这一笔装饰刷新会打断组字，候选框里的字就没了。
      // 等组字结束再来，组字结束本身会让 CodeMirror 再走一次 update。
      // （脚本里的 insertText 不走组字，所以验收覆盖不到这一条，只能靠这条守卫。）
      if (view.composing) {
        this.later(view, parseTo, 120)
        return
      }
      if (parseTo !== null) forceParsing(view, parseTo)
      view.dispatch({ effects: decorationsRefreshEffect.of(null) })
      // `forceParsing` 是有时间预算的：机器忙的时候一次推不到视口末尾，
      // 而装饰是照着语法树算的，树没铺到的地方就会露出原始 markdown。
      // 所以要一直补到铺满为止（次数封顶，避免文档本身有问题时空转）。
      if (syntaxTree(view.state).length < view.viewport.to && this.attempts < 40) {
        this.attempts += 1
        this.later(view, view.viewport.to, delay)
      }
    }, 0)
  }
})

// 这几个必须一起装进编辑器：`livePreviewField` 要读前两个 field，
// 读不到就当成「没有焦点、不在导出」，那一行源码就永远不会显形；
// `parseRefresh` 负责在解析推进后叫它重算。
export const livePreview: Extension = [
  editorFocusField,
  cleanExportField,
  documentFileUrlField,
  livePreviewField,
  inlineMathAtomicRanges,
  renderedPrefixAtoms,
  renderedSelection,
  inlineMathNavigation,
  horizontalNavigation,
  parseRefresh,
]
