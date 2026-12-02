import katex from 'katex'
import { scanMath } from './math-scan'
import { unescapeTablePipes } from '../../shared/markdown-tables'

// 把编辑器画出来的 DOM 翻译成一篇干净的 HTML。
//
// 编辑器里的 DOM 是给**编辑**用的：每一行是一个 `<div class="cm-line">`，加粗是
// `<span class="cm-md-strong">`。这套结构只在我们自己的 CSS 下才成立，拿到别处就散架：
// 复制到微信、Word 里加粗不再是加粗，而每个 div 还会被当成一个段落，凭空多出一堆空行。
//
// 所以这里做一次翻译：行 → `<p>`，连续的同类行合并成 `<ul>`/`<ol>`/`<blockquote>`/`<pre>`，
// 装饰类 → 语义标签。**只读**：它不改编辑器里的任何东西，改的是要交出去的那份拷贝。

import { cleanStyle } from './html-sanitize'

/** 元素上的装饰类 → 语义标签。没登记的类原样透传（KaTeX、mermaid、图片要保住）。 */
const INLINE_TAGS: Record<string, string> = {
  'cm-md-strong': 'strong',
  'cm-md-em': 'em',
  'cm-md-strike': 's',
  'cm-md-inlinecode': 'code',
  'cm-md-highlight': 'mark',
}

/** 这些是编辑器自己的零件，交出去的文档里不该出现。 */
const DROP_CLASSES = new Set([
  'cm-widgetBuffer',
  'cm-md-li-bullet',
  'cm-md-listmark',
  'cm-md-quotemark',
  'code-copy-anchor',
  'code-copy-btn',
  'cm-md-jump-flash',
  // 光标所在的那一行会把 markdown 标记（`**`、`#`、`==` 等）露出来给人看，
  // 它们不属于正文，交出去的那份里不能带
  'cm-md-marker',
  'cm-md-table-caret-anchor',
  'cm-md-table-marker',
  'cm-md-table-paragraph',
])

type LineKind = 'code' | 'li' | 'hr' | 'table' | 'empty' | 'p' | `h${1 | 2 | 3 | 4 | 5 | 6}`

function escapeText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/**
 * 正文里的制表符：HTML 默认把它和空格一样折叠，编辑器里却是一段留白。
 * 只给制表符本身保留空白，别处的空格照常折叠；行内样式在别的应用里粘贴也有效。
 */
function proseText(value: string): string {
  return escapeText(value).replace(/\t+/g, tabs => `<span style="white-space: pre">${tabs}</span>`)
}

function escapeAttribute(value: string): string {
  return escapeText(value).replace(/"/g, '&quot;')
}

const DROP_SELECTOR = Array.from(DROP_CLASSES, name => `.${name}`).join(',')

/**
 * 这一行交出去的文字：编辑器零件（DROP_CLASSES）里的字不算。
 * 只有 `>` 的空引用行会露出引用标记，但它和空行一样不是内容。
 */
function deliveredText(line: HTMLElement): string {
  let text = ''
  const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.parentElement?.closest(DROP_SELECTOR)) text += node.textContent ?? ''
  }
  return text
}

function lineKind(line: HTMLElement, includeList = true): LineKind {
  const classes = line.classList
  for (let level = 1; level <= 6; level++) {
    if (classes.contains(`cm-md-atxheading${level}`)) return `h${level}` as LineKind
  }
  // 图表沿用围栏行的代码块类，已有 SVG 时不能再按代码围栏删掉。
  if (line.querySelector('.cm-md-mermaid svg')) return 'p'
  if (classes.contains('cm-md-codeblock')) return 'code'
  if (classes.contains('cm-md-hr')) return 'hr'
  if (line.querySelector('.cm-md-table-widget') || classes.contains('cm-md-table-row') || classes.contains('cm-md-table-delimiter')) return 'table'
  if (classes.contains('cm-md-frontmatter')) return 'empty'
  if (includeList) for (let depth = 0; depth <= 6; depth++) {
    if (classes.contains(`cm-md-li-${depth}`)) return 'li'
  }
  // cm-widgetBuffer 是 CodeMirror 在隐藏区间旁边垫的占位图，不是内容（引用里的空行 `>` 就带着它）
  if (deliveredText(line).trim() === '' && line.querySelector('img:not(.cm-widgetBuffer)') === null) return 'empty'
  return 'p'
}

/** 列表项在源码里的层级（`cm-md-li-N` 的 N）。 */
function listDepth(line: HTMLElement): number {
  for (let depth = 6; depth >= 0; depth--) {
    if (line.classList.contains(`cm-md-li-${depth}`)) return depth
  }
  return 0
}

/** 这一行是不是有序列表（`1.` 这种序号是用户写的，会留在行里）。 */
function isOrdered(line: HTMLElement): boolean {
  // 选区从第一项的文字起选时，序号不在选区里，行上的属性还在（有序待办项的序号也不显示）
  if (line.dataset.listNumber !== undefined || line.classList.contains('cm-md-li-ordered')) return true
  const mark = line.querySelector('.cm-md-listmark')
  return !!mark && /^\s*\d+[.)]/.test(mark.textContent ?? '')
}

/** 行内样式沿用显示 HTML 时的白名单，语义标签补齐继承的文字颜色。 */
function inlineStyleAttribute(node: HTMLElement, inheritedColor = ''): string {
  let style = cleanStyle(node.getAttribute('style') ?? '')
  if (inheritedColor && !node.style.color) style += `${style ? '; ' : ''}color: ${inheritedColor}`
  return style ? ` style="${escapeAttribute(style)}"` : ''
}

function withInlineStyle(node: HTMLElement, html: string): string {
  const attribute = inlineStyleAttribute(node)
  return attribute ? `<span${attribute}>${html}</span>` : html
}

function inlineHTML(node: Node, inheritedColor = ''): string {
  if (node.nodeType === Node.TEXT_NODE) return proseText(node.textContent ?? '')
  if (!(node instanceof HTMLElement)) return ''

  const classes = node.classList
  for (const dropped of DROP_CLASSES) {
    if (classes.contains(dropped)) return ''
  }
  const color = node.style.color || inheritedColor
  // 属性区是文件的元数据，不属于正文
  if (classes.contains('cm-md-frontmatter')) return ''
  if (classes.contains('cm-md-html-block') || classes.contains('cm-md-html-inline')) {
    return withInlineStyle(node, childrenHTML(node, color))
  }
  if (classes.contains('cm-md-link')) {
    // 渲染已按 CommonMark 解析目标；这里只做协议校验和 HTML 属性转义。
    const href = node.getAttribute('data-href') ?? ''
    // Resolve relative links against an inert base when checking the scheme.
    // Retain the original path and anchor in the exported HTML.
    try {
      const protocol = new URL(href, 'https://colamd.invalid/').protocol
      if (['http:', 'https:', 'mailto:', 'tel:', 'file:'].includes(protocol)) {
        // 为 a、mark 补齐继承的文字颜色，避免浏览器默认色覆盖。
        return `<a href="${escapeAttribute(href)}"${inlineStyleAttribute(node, inheritedColor)}>${childrenHTML(node, color)}</a>`
      }
    } catch {
      // Invalid URL: keep the link text and formatting.
    }
    return withInlineStyle(node, childrenHTML(node, color))
  }
  if (classes.contains('cm-md-footnote-ref')) {
    return `<sup${inlineStyleAttribute(node)}>${escapeText(node.textContent ?? '')}</sup>`
  }
  // 正在编辑的完整行内公式也要交成渲染结果；局部复制保留所选原文。
  if (classes.contains('cm-md-math-source')) {
    return mathSourceHTML(node.textContent ?? '', !!node.closest('.cm-md-table-cell'))
  }
  if (classes.contains('cm-md-mermaid-ready')) return node.querySelector('svg')?.outerHTML ?? ''
  // 公式（KaTeX）与图片已经能独立显示，保留其 HTML。
  if (classes.contains('cm-md-math') || classes.contains('cm-md-mermaid')) {
    return node.innerHTML
  }
  if (node.tagName === 'IMG') return node.outerHTML
  if (node.tagName === 'BR') return '<br>'
  if (classes.contains('cm-md-image')) {
    // 编辑器给图片套了一层定位用的 span，交出去的文档里只要那张图
    const img = node.querySelector('img')
    return img ? img.outerHTML : ''
  }

  for (const [className, tag] of Object.entries(INLINE_TAGS)) {
    if (classes.contains(className)) return `<${tag}${inlineStyleAttribute(node, tag === 'mark' ? inheritedColor : '')}>${childrenHTML(node, color)}</${tag}>`
  }
  // 移除编辑器包装，保留行内内容和样式。
  return withInlineStyle(node, childrenHTML(node, color))
}

const isMathSource = (node: Node): node is HTMLElement => node instanceof HTMLElement && node.classList.contains('cm-md-math-source')

function childrenHTML(node: Node, inheritedColor = ''): string {
  const children = Array.from(node.childNodes)
  let html = ''
  for (let index = 0; index < children.length; index++) {
    const child = children[index]
    if (!isMathSource(child)) {
      html += inlineHTML(child, inheritedColor)
      continue
    }
    // 表格里被藏起来的转义符会把正在编辑的公式切成几段，中间只隔着 CM 的占位元素；
    // 拼回同一个公式再渲染，否则每段都不是完整公式，只能交出源码。
    let source = child.textContent ?? '', last = index
    for (let next = index + 1; next < children.length; next++) {
      const part = children[next]
      if (isMathSource(part)) { source += part.textContent ?? ''; last = next }
      else if (!(part instanceof HTMLElement) || part.textContent) break
    }
    html += mathSourceHTML(source, !!child.closest('.cm-md-table-cell'))
    index = last
  }
  return html
}

/** 一行里的正文（去掉列表标记、复制按钮这些零件）。 */
function lineHTML(line: HTMLElement): string {
  return childrenHTML(line)
}

/**
 * 开一个列表标签。
 *
 * 有序列表的起点由第一项写的数字决定（CommonMark 只认它，后面的数字一律重排，
 * 所以 `<li>` 里不带 `value`）。这里读的是渲染后的那一份，第一项的序号一定就是原文。
 */
function listTag(line: HTMLElement, ordered: boolean): string {
  if (!ordered) return '<ul>'
  const start = Number.parseInt(line.querySelector('.cm-md-listmark')?.textContent ?? line.dataset.listNumber ?? '', 10)
  return Number.isFinite(start) && start !== 1 ? `<ol start="${start}">` : '<ol>'
}

/**
 * 列表 → `<ul>` / `<ol>`。
 *
 * 嵌套的列表必须是父 `<li>` 的孩子（`<li>父<ul><li>子</li></ul></li>`）。写成
 * `<li>父</li><ul>…</ul>` 就是非法结构：浏览器自己猜，Typora 与 Word 猜得各不相同。
 * 2026-09-26 报的「粘到 Typora 里整篇变成项目符号」就是它。
 * 所以用一个栈：`<li>` 先不闭合，下一层列表直接开在它里面。
 */
function renderList(lines: HTMLElement[]): string {
  let html = ''
  const open: { depth: number; ordered: boolean }[] = []
  const tagOf = (ordered: boolean): string => (ordered ? 'ol' : 'ul')

  for (const line of lines) {
    const depth = listDepth(line)
    const ordered = isOrdered(line)
    // 续行（一项里的第二行起）接在这一项后面，不是新的一项
    if (!line.classList.contains('cm-md-li-start') && open.length > 0 && open[open.length - 1].depth === depth) {
      const content = lineHTML(line).replace(/^\s+/, '')
      if (content.trim() !== '') html += `<br>${content}`
      continue
    }
    while (open.length > 0 && open[open.length - 1].depth > depth) {
      html += `</li></${tagOf(open.pop()!.ordered)}>`
    }
    if (open.length === 0 || open[open.length - 1].depth < depth) {
      html += listTag(line, ordered)
      open.push({ depth, ordered })
    } else if (open[open.length - 1].ordered !== ordered) {
      // 同一层换了列表类型
      html += `</li></${tagOf(open.pop()!.ordered)}>${listTag(line, ordered)}`
      open.push({ depth, ordered })
    } else {
      html += '</li>'
    }
    // 行首的空格是缩进，不是内容
    html += `<li>${lineHTML(line).replace(/^\s+/, '')}`
  }
  while (open.length > 0) html += `</li></${tagOf(open.pop()!.ordered)}>`
  return html
}

type ListPath = { list: number; item: number; quotes: number; start?: number }[]

/** 表格等块包装从首个源码行读取归属。 */
function sourceLine(node: Node): HTMLElement | null {
  if (!(node instanceof HTMLElement)) return null
  return node.classList.contains('cm-line') ? node : node.querySelector<HTMLElement>('.cm-line')
}

function listContext(node: Node): ListPath | null {
  const line = sourceLine(node)
  if (!line?.classList.contains('cm-md-li') || !line.dataset.listPath) return null
  return JSON.parse(line.dataset.listPath) as ListPath
}

function nextQuote(node: Node, ownerDepth: number, quoteDepth: number): number | undefined {
  const line = sourceLine(node)
  if (!line?.classList.contains('cm-md-blockquote')) return
  const depth = quoteDepth + Number(line.dataset.quoteSkip ?? 0)
  const item = listContext(node)?.[ownerDepth + 1]
  if (item && item.quotes <= depth) return
  const path = line.dataset.quotePath ? JSON.parse(line.dataset.quotePath) as number[] : [-1]
  return path[depth]
}

/** 同一个源码 ListItem 的多段、表格和子列表，共用一个 li。 */
function renderOwnedList(nodes: Node[], depth: number, quoteDepth: number, wrapTables: boolean): string {
  let html = '', index = 0
  while (index < nodes.length) {
    const first = listContext(nodes[index])![depth]
    const tag = first.start === undefined ? 'ul' : 'ol'
    html += first.start !== undefined && first.start !== 1 ? `<ol start="${first.start}">` : `<${tag}>`
    while (index < nodes.length && listContext(nodes[index])![depth].list === first.list) {
      const { item, start } = listContext(nodes[index])![depth]
      const group: Node[] = []
      while (index < nodes.length) {
        const path = listContext(nodes[index])![depth]
        if (path.list !== first.list || path.item !== item) break
        group.push(nodes[index++])
      }
      const body = blocksHTML(group, wrapTables, depth, quoteDepth)
      // 单段紧凑列表沿用原来的 li>文字；多块列表保留段落边界。
      const singleParagraph = body.startsWith('<p>') && body.indexOf('</p>') === body.length - 4
      const content = singleParagraph ? body.slice(3, -4).trimStart() : body
      const digits = Math.min(4, String(start ?? 1).length)
      const task = wrapTables && sourceLine(group[0])?.classList.contains('cm-md-li-task')
        ? /^(?:<p>)?([☐☑])/.exec(content)?.[1] : undefined
      const attrs = task ? ` data-task` : wrapTables && digits > 1 ? ` data-digits="${digits}"` : ''
      html += `<li${attrs}>${task ? content.replace(task, `<span class="colamd-task">${task}</span>`) : content}</li>`
    }
    html += `</${tag}>`
  }
  return html
}

function isCodeFenceStart(line: HTMLElement): boolean {
  if (line.dataset.codeBlock !== undefined) return line.dataset.codeFence === 'open'
  return line.classList.contains('cm-md-codeblock-first') || /^(`{3,}|~{3,})/.test((line.textContent ?? '').trimStart())
}

function isCodeFenceEnd(line: HTMLElement): boolean {
  if (line.dataset.codeBlock !== undefined) return line.dataset.codeFence === 'close'
  return line.classList.contains('cm-md-codeblock-last') || /^(`{3,}|~{3,})\s*$/.test((line.textContent ?? '').trim())
}

function renderCode(lines: HTMLElement[]): string {
  const failedDiagram = lines[0]?.querySelector('.cm-md-mermaid-failed > code')
  if (failedDiagram) return `<pre><code>${escapeText(failedDiagram.textContent ?? '')}</code></pre>`
  // 选区只伸进了开头的围栏行：一行代码也没选，不交出一个空代码块
  if (lines.length === 1 && isCodeFenceStart(lines[0])) return ''
  // 第一行是首行围栏，最后一行是收尾围栏；若选区只截取内部几行，则不截断内容
  let body = lines
  if (body.length > 0 && isCodeFenceStart(body[0])) {
    body = body.slice(1)
  }
  if (body.length > 0 && isCodeFenceEnd(body[body.length - 1])) {
    body = body.slice(0, -1)
  }
  const code = body.map((line) => line.textContent ?? '').join('\n')
  return `<pre><code>${escapeText(code)}</code></pre>`
}

function renderGroup(kind: LineKind, lines: HTMLElement[], ownerDepth: number, wrapTables: boolean): string {
  if (kind === 'code') return renderCode(lines)
  if (kind === 'li') return renderList(lines)
  if (kind === 'table') {
    let html = ''
    let head = ''
    let body: string[] = []
    const flush = () => {
      if (head || body.length) {
        let table = `<table>${head}<tbody>${body.join('')}</tbody></table>`
        if (wrapTables) table = `<div class="colamd-table-scroll">${table}</div>`
        const first = lines[0]
        // 带 listPath 的行由列表归属逻辑处理；独立合入 main 时沿用旧列表信息。
        if (first.classList.contains('cm-md-li') && !first.dataset.listPath) {
          const ordered = isOrdered(first)
          table = `${listTag(first, ordered)}<li>${table}</li></${ordered ? 'ol' : 'ul'}>`
        }
        html += table
      }
      head = ''
      body = []
    }
    for (const line of lines) {
      if (line.classList.contains('cm-md-table-delimiter')) continue
      const header = line.classList.contains('cm-md-table-header')
      const cells = tableCellsHTML(Array.from(line.querySelectorAll<HTMLElement>('.cm-md-table-cell')), header ? 'th' : 'td')
      if (header) {
        flush()
        head = `<thead><tr>${cells}</tr></thead>`
      } else body.push(`<tr>${cells}</tr>`)
      if (line.classList.contains('cm-md-table-last')) {
        flush()
      }
    }
    flush()
    return html
  }
  if (kind === 'hr') return '<hr>'
  // 空行在 markdown 里只是段落分隔，元素本身已经把它表达出来了。
  // 再输出一个 `<p><br></p>` 就是**多一段**：粘到 Typora 里段落之间会凭空多一行
  //（2026-10-06 报的），导出的 HTML 在浏览器里同样多一截空白。
  if (kind === 'empty') return ''
  if (kind.startsWith('h')) {
    const level = kind.slice(1)
    return `<h${level}>${lineHTML(lines[0])}</h${level}>`
  }
  const separator = ownerDepth >= 0 && lines.length > 1 ? '<br>' : '\n'
  return `<p>${lines.map(line => {
    const content = lineHTML(line)
    return line.dataset.listPath ? content.replace(/^[ \t]+/, '') : content
  }).join(separator)}</p>`
}

/** 同类且可合并的块：列表、引用、代码要合起来才成形。 */
function mergeable(kind: LineKind): boolean {
  return kind === 'code' || kind === 'li' || kind === 'table'
}

/** 把一串「行」按块翻译成 HTML。行与行之间是编辑器自己的排版，这里重建文档结构。 */
function blocksHTML(nodes: Node[], wrapTables = false, ownerDepth = -1, quoteDepth = 0): string {
  let html = ''
  let index = 0
  while (index < nodes.length) {
    const node = nodes[index]
    const context = listContext(node)
    // 谁在语法树里更靠外，就先生成谁。每层引用用自身起点分组。
    const quote = nextQuote(node, ownerDepth, quoteDepth)
    if (quote !== undefined) {
      let end = index + 1
      while (end < nodes.length && nextQuote(nodes[end], ownerDepth, quoteDepth) === quote) end++
      const body = blocksHTML(nodes.slice(index, end), wrapTables, ownerDepth, quoteDepth + 1)
      if (body) html += `<blockquote>${body}</blockquote>`
      index = end
      continue
    }
    if (context && context.length > ownerDepth + 1) {
      const group = [node]
      while (++index < nodes.length) {
        if ((listContext(nodes[index])?.length ?? 0) <= ownerDepth + 1 ||
            nextQuote(nodes[index], ownerDepth, quoteDepth) !== undefined) break
        group.push(nodes[index])
      }
      // 从子列表跨到父项的下一项，仍须保留共同外层；只选子项则不补未选父层。
      const depth = ownerDepth < 0
        ? group.reduce((min, part) => Math.min(min, listContext(part)!.length - 1), context.length - 1)
        : ownerDepth + 1
      html += renderOwnedList(group, depth, quoteDepth, wrapTables)
      continue
    }
    if (!isLineElement(node)) {
      // 选区从一个行的中间开始或结束：连续的行内片段属于同一行，要合成一个段落。
      // 不合并的话，`含 **加粗**、` 会变成「含」「加粗」「、」三个段落。
      const inline: Node[] = []
      while (index < nodes.length && !isLineElement(nodes[index])) {
        inline.push(nodes[index])
        index += 1
      }
      // 同一行里跨了几个单元格：交出这几格组成的一行表格，否则格子之间的分隔会丢，两格并成一段
      const cells = inline.filter((part): part is HTMLElement => part instanceof HTMLElement && part.classList.contains('cm-md-table-cell'))
      if (cells.length > 1) {
        html += cells.some(cell => cell.getAttribute('role') === 'columnheader')
          ? `<table><thead><tr>${tableCellsHTML(cells, 'th')}</tr></thead></table>`
          : `<table><tbody><tr>${tableCellsHTML(cells, 'td')}</tr></tbody></table>`
        continue
      }
      const merged = inline.map(node => inlineHTML(node)).join('')
      if (merged.trim() !== '') html += `<p>${merged}</p>`
      continue
    }
    const kind = lineKind(node, !context)
    const group = [node]
    const paragraph = node.dataset.listParagraph
    if (mergeable(kind) || (kind === 'p' && paragraph)) {
      let next = index + 1
      while (next < nodes.length) {
        const candidate = nodes[next]
        if (!(candidate instanceof HTMLElement) || lineKind(candidate, !listContext(candidate)) !== kind ||
            nextQuote(candidate, ownerDepth, quoteDepth) !== undefined ||
            (kind === 'code' && candidate.dataset.codeBlock !== node.dataset.codeBlock) ||
            (kind === 'p' && candidate.dataset.listParagraph !== paragraph)) break
        group.push(candidate)
        next += 1
      }
      index = next
    } else {
      index += 1
    }
    html += renderGroup(kind, group, ownerDepth, wrapTables)
  }
  return html
}

/** 这一行是不是编辑器画出来的行（选区完整盖住的行）。 */
function isLineElement(node: Node): node is HTMLElement {
  return node instanceof HTMLElement && node.classList.contains('cm-line')
}

/** 与普通行内样式翻译分开，公式内部的颜色由 KaTeX 保留，外层颜色自然继承。 */
function mathSourceHTML(source: string, inTable = false): string {
  const range = scanMath(source)[0]
  if (range?.from === 0 && range.to === source.length) {
    try { return katex.renderToString(inTable ? unescapeTablePipes(range.code) : range.code, { displayMode: false, throwOnError: true, trust: false }) }
    catch { /* 无效公式保留源码，不能丢字。 */ }
  }
  return escapeText(source)
}

function tableCellsHTML(cells: HTMLElement[], tag: 'th' | 'td'): string {
  return cells.map(cell => `<${tag} style="overflow-wrap:anywhere;word-break:normal;text-align:${cell.style.textAlign || 'left'}">${childrenHTML(cell).replace(/^[ \t]+|[ \t]+$/g, '')}</${tag}>`).join('')
}

/**
 * 列表/引用归属与分组都读取源码行；先展开表格的布局包装，保留每行的归属信息。
 * 块间留白（段落排版的 `.cm-md-block-space`）只是屏幕上的空白，不是内容，去掉才不会把一个列表、引用切成两段。
 */
function tableLines(nodes: Node[]): Node[] {
  const space = (node: Node) => node instanceof HTMLElement && node.classList.contains('cm-md-block-space')
  return nodes.flatMap(node => node instanceof HTMLElement && node.classList.contains('cm-md-table-widget')
    ? Array.from(node.childNodes) : [node]).filter(node => !space(node))
}

/** 选中的一段 → 干净的 HTML。复制用它。 */
export function selectionHTMLFrom(fragment: DocumentFragment): string {
  return blocksHTML(tableLines(Array.from(fragment.childNodes)))
}

/** 整篇文档 → 干净的 HTML。导出 HTML 用它。 */
export function documentHTMLFrom(root: HTMLElement): string {
  return blocksHTML(tableLines(Array.from(root.children)), true)
}
