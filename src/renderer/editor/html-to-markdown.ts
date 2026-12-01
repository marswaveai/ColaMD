// 从网页、Word、Google 文档、飞书这类富文本处复制来的 HTML，粘贴时换成 Markdown。
//
// 只认带语义的格式：标题、强调、链接、代码、列表、引用、表格、图片、分隔线。
// 剩下的只有 div、span 而没有任何格式时（编辑器、终端复制出来的代码就是这样），
// 返回 null，交回纯文本粘贴：HTML 会把这类文字里的空白折叠掉，纯文本才是原样。

const SKIP = new Set(['SCRIPT', 'STYLE', 'META', 'LINK', 'HEAD', 'TITLE', 'NOSCRIPT', 'TEMPLATE', 'BUTTON', 'SELECT', 'TEXTAREA', 'SVG', 'CANVAS', 'IFRAME', 'OBJECT'])
const BLOCKS = new Set([
  'P', 'DIV', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'PRE', 'TABLE', 'HR',
  'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'MAIN', 'ASIDE', 'NAV', 'FIGURE', 'FIGCAPTION', 'DL', 'DT', 'DD',
  'ADDRESS', 'CENTER', 'DETAILS', 'SUMMARY', 'BODY', 'HTML',
])
const BLOCK_SELECTOR = [...BLOCKS].join(',')
/** 出现任何一个才算有格式；Google 文档、飞书用 span 的样式写粗斜体，另外判断。 */
const SEMANTIC = 'p,h1,h2,h3,h4,h5,h6,ul,ol,li,blockquote,pre,table,hr,strong,b,em,i,s,del,strike,code,a[href],img[src],mark'
const MSO_LIST = /mso-list:\s*l\d+\s+level(\d+)/i

type Kind = 'paragraph' | 'list' | 'other'
interface Block { md: string; kind: Kind }

/** 正文里会被读成 Markdown 语法的字符。下划线只在词边界转义，`snake_case` 保持原样。 */
function escapeText(text: string): string {
  return text
    .replace(/[\\`*[\]$]/g, '\\$&')
    .replace(/<(?=[A-Za-z/!?])/g, '\\<')
    .replace(/(^|[^\p{L}\p{N}])_|_(?=$|[^\p{L}\p{N}])/gu, (match) => match.replace('_', '\\_'))
    .replace(/~~/g, '\\~\\~')
    .replace(/==/g, '\\=\\=')
    .replace(/&(?=#?\w+;)/g, '\\&')
}

/** 行首的 `#`、`>`、`-`、`1.` 会变成块标记，转义成普通字符。 */
function escapeLineStarts(text: string): string {
  return text.split('\n').map((line) => line
    .replace(/^(\s*)(#{1,6}(?=\s|$)|>|[-+](?=\s)|=+\s*$)/, '$1\\$2')
    .replace(/^(\s*\d+)([.)])(?=\s)/, '$1\\$2')).join('\n')
}

/** 首尾的空白留在标记外面，`** 粗 **` 不是加粗。 */
function wrap(content: string, mark: string): string {
  const match = /^(\s*)([\s\S]*?)(\s*)$/.exec(content)!
  return match[2] ? `${match[1]}${mark}${match[2]}${mark}${match[3]}` : content
}

function style(element: Element): string {
  return element.getAttribute('style') ?? ''
}

function isBold(element: Element): boolean {
  const weight = /font-weight:\s*(\w+)/i.exec(style(element))?.[1]
  if (element.tagName === 'B' || element.tagName === 'STRONG') return !weight || !/^(normal|[1-5]00)$/i.test(weight)
  return !!weight && /^(bold|bolder|[6-9]00)$/i.test(weight)
}

function isItalic(element: Element): boolean {
  const value = /font-style:\s*(\w+)/i.exec(style(element))?.[1]
  if (element.tagName === 'EM' || element.tagName === 'I') return !value || value !== 'normal'
  return value === 'italic' || value === 'oblique'
}

function isStrike(element: Element): boolean {
  return ['S', 'DEL', 'STRIKE'].includes(element.tagName) || /text-decoration[^;]*line-through/i.test(style(element))
}

function isHidden(element: Element): boolean {
  return /display:\s*none/i.test(style(element)) || /mso-list:\s*ignore/i.test(style(element)) || element.tagName === 'O:P'
}

function codeSpan(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length))
  const fence = '`'.repeat(longest + 1)
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : ''
  return `${fence}${pad}${text}${pad}${fence}`
}

function linkTarget(url: string): string {
  return /[\s()<>]/.test(url) ? `<${url.replace(/[<>]/g, encodeURIComponent)}>` : url
}

/** 一个元素里的行内内容。块级子元素在这里按空格连接（例如链接里包了一段 div）。 */
function inline(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return escapeText((node.textContent ?? '').replace(/[\s ]+/g, ' '))
  if (!(node instanceof Element) || SKIP.has(node.tagName) || isHidden(node)) return ''
  const tag = node.tagName
  if (tag === 'BR') return '\n'
  if (tag === 'IMG') {
    const src = node.getAttribute('src') ?? ''
    const alt = escapeText(node.getAttribute('alt') ?? '')
    // 内嵌的 data: 图片动辄几百 KB，写进 Markdown 原文没法编辑，只留替代文字
    return src && !src.startsWith('data:') ? `![${alt}](${linkTarget(src)})` : alt
  }
  if (tag === 'INPUT') return ''
  if (tag === 'CODE' || tag === 'KBD' || tag === 'SAMP' || tag === 'TT') {
    const text = (node.textContent ?? '').replace(/ /g, ' ')
    return text.trim() ? codeSpan(text) : text
  }
  let content = [...node.childNodes].map(inline).join('')
  if (tag === 'A') {
    const href = node.getAttribute('href') ?? ''
    if (href && !/^\s*(javascript|vbscript|data):/i.test(href) && !href.startsWith('#') && content.trim()) {
      return `[${content.trim()}](${linkTarget(href)})`
    }
    return content
  }
  if (tag === 'MARK') content = wrap(content, '==')
  if (isStrike(node)) content = wrap(content, '~~')
  if (isItalic(node)) content = wrap(content, '*')
  if (isBold(node)) content = wrap(content, '**')
  return content
}

function paragraph(text: string): string {
  return escapeLineStarts(text.split('\n').map((line) => line.trim()).join('\n').replace(/^\n+|\n+$/g, ''))
}

function indent(text: string, width: number): string {
  const pad = ' '.repeat(width)
  return text.split('\n').map((line, index) => index === 0 || line === '' ? line : pad + line).join('\n')
}

function joinBlocks(blocks: Block[], inItem = false): string {
  return blocks.map((block, index) => {
    if (index === 0) return block.md
    // 列表项里的子列表紧跟着上面那一段，不空行
    const tight = inItem && block.kind === 'list' && blocks[index - 1].kind === 'paragraph'
    return (tight ? '\n' : '\n\n') + block.md
  }).join('')
}

function listItem(item: Element, marker: string): string {
  const box = item.querySelector(':scope > input[type=checkbox], :scope > p > input[type=checkbox], :scope > label > input[type=checkbox]') as HTMLInputElement | null
  const task = box ? (box.checked || box.hasAttribute('checked') ? '[x] ' : '[ ] ') : ''
  const body = joinBlocks(blocks(item), true)
  return marker + task + indent(body, marker.length)
}

function list(element: Element): Block {
  const ordered = element.tagName === 'OL'
  let number = Number(element.getAttribute('start') ?? 1) || 1
  const items = [...element.children].filter((child) => child.tagName === 'LI')
  const rendered = items.map((item) => listItem(item, ordered ? `${number++}. ` : '- '))
  const loose = rendered.some((md) => /\n\n/.test(md))
  return { md: rendered.join(loose ? '\n\n' : '\n'), kind: 'list' }
}

function table(element: HTMLTableElement): Block | null {
  const rows = [...element.rows].map((row) => [...row.cells].map((cell) =>
    paragraph(inline(cell)).replace(/\n/g, ' ').replace(/\|/g, '\\|').trim()))
  if (rows.length === 0) return null
  const columns = Math.max(...rows.map((row) => row.length))
  const line = (cells: string[]) => '| ' + Array.from({ length: columns }, (_, index) => cells[index] ?? '').join(' | ') + ' |'
  const [head, ...body] = rows
  return { md: [line(head), '| ' + Array(columns).fill('---').join(' | ') + ' |', ...body.map(line)].join('\n'), kind: 'other' }
}

function preText(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? ''
  if (!(node instanceof Element) || SKIP.has(node.tagName)) return ''
  if (node.tagName === 'BR') return '\n'
  const text = [...node.childNodes].map(preText).join('')
  // 有的网站把每行代码包成一个块，块之间没有换行符
  return BLOCKS.has(node.tagName) && node.tagName !== 'PRE' && !text.endsWith('\n') ? text + '\n' : text
}

function codeBlock(element: Element): Block {
  const code = preText(element).replace(/ /g, ' ').replace(/\n+$/, '')
  const classes = `${element.className} ${element.querySelector('code')?.className ?? ''}`
  const language = /(?:^|\s)(?:language|lang)-([\w+#.-]+)/.exec(classes)?.[1] ?? ''
  const longest = Math.max(2, ...(code.match(/`{3,}/g) ?? []).map((run) => run.length))
  const fence = '`'.repeat(longest + 1)
  return { md: `${fence}${language}\n${code}\n${fence}`, kind: 'other' }
}

/** Word 的列表是一串带 `mso-list` 样式的段落，项目符号写在一个隐藏的 span 里。 */
function wordList(paragraphs: Element[]): Block {
  const lines: string[] = []
  const widths: number[] = []
  for (const p of paragraphs) {
    const level = Number(MSO_LIST.exec(style(p))?.[1] ?? 1)
    const bullet = [...p.querySelectorAll('span')].find((span) => /mso-list:\s*ignore/i.test(style(span)))?.textContent?.trim() ?? ''
    const ordered = /^\(?[\da-z]+[.)]$/i.test(bullet)
    widths.length = Math.min(widths.length, level - 1)
    const pad = widths.reduce((sum, width) => sum + width, 0)
    const marker = ordered ? `${bullet.replace(/^\(?(\w+)[.)]$/, (_, n) => /^\d+$/.test(n) ? n : '1')}. ` : '- '
    widths[level - 1] = marker.length
    lines.push(' '.repeat(pad) + marker + paragraph(inline(p)).replace(/\n/g, ' '))
  }
  return { md: lines.join('\n'), kind: 'list' }
}

/** 一个容器里的块：连续的行内内容合成一段，块级元素各自成块。 */
function blocks(container: Node): Block[] {
  const result: Block[] = []
  let buffer = ''
  const flush = () => {
    const text = paragraph(buffer)
    if (text.trim()) result.push({ md: text, kind: 'paragraph' })
    buffer = ''
  }
  const children = [...container.childNodes]
  for (let index = 0; index < children.length; index++) {
    const child = children[index]
    // 行内元素里包着段落、列表（Google 文档整段外面套一个 <b>）时，按透明的容器展开
    const wrapper = child instanceof Element && !BLOCKS.has(child.tagName) && !SKIP.has(child.tagName) && !!child.querySelector(BLOCK_SELECTOR)
    if (wrapper) {
      flush()
      result.push(...blocks(child))
      continue
    }
    if (!(child instanceof Element) || !BLOCKS.has(child.tagName) && !MSO_LIST.test(style(child))) {
      buffer += inline(child)
      continue
    }
    if (SKIP.has(child.tagName) || isHidden(child)) continue
    flush()
    if (MSO_LIST.test(style(child))) {
      const run: Element[] = []
      while (index < children.length) {
        const next = children[index]
        if (next instanceof Element && MSO_LIST.test(style(next))) run.push(next)
        else if (next instanceof Element || (next.textContent ?? '').trim()) break
        index++
      }
      index--
      result.push(wordList(run))
      continue
    }
    const tag = child.tagName
    if (/^H[1-6]$/.test(tag)) {
      const text = paragraph(inline(child)).replace(/\n/g, ' ')
      if (text) result.push({ md: '#'.repeat(Number(tag[1])) + ' ' + text, kind: 'other' })
    } else if (tag === 'UL' || tag === 'OL') {
      const block = list(child)
      if (block.md) result.push(block)
    } else if (tag === 'PRE') result.push(codeBlock(child))
    else if (tag === 'BLOCKQUOTE') {
      const inner = joinBlocks(blocks(child))
      if (inner) result.push({ md: inner.split('\n').map((line) => line ? '> ' + line : '>').join('\n'), kind: 'other' })
    } else if (tag === 'TABLE') {
      const block = table(child as HTMLTableElement)
      if (block) result.push(block)
    } else if (tag === 'HR') result.push({ md: '---', kind: 'other' })
    else if (tag === 'LI') result.push({ md: listItem(child, '- '), kind: 'list' })
    else result.push(...blocks(child))
  }
  flush()
  return result
}

/** 粘贴的 HTML 换成 Markdown；没有任何格式、或换不出内容时返回 null，用纯文本。 */
export function htmlToMarkdown(html: string): string | null {
  const doc = new DOMParser().parseFromString(html, 'text/html')
  const body = doc.body
  if (!body) return null
  const formatted = body.querySelector(SEMANTIC)
    || [...body.querySelectorAll('span, font')].some((element) => isBold(element) || isItalic(element) || isStrike(element))
    || MSO_LIST.test(body.innerHTML)
  if (!formatted) return null
  const markdown = joinBlocks(blocks(body)).replace(/[ \t]+$/gm, '')
  return markdown.trim() ? markdown : null
}
