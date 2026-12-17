import { parser } from '@lezer/markdown'
import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import { tableMarkdown } from './markdown-tables'

export interface MarkdownNode {
  type: string
  value?: string
  depth?: number
  ordered?: boolean
  start?: number
  url?: string
  alt?: string
  lang?: string
  meta?: string
  children?: MarkdownNode[]
  position?: { start: { offset?: number }; end: { offset?: number } }
}

export function mermaidCode(node: MarkdownNode): string | undefined {
  if (node.type === 'code' && node.lang === 'mermaid' && !node.meta && node.value?.trim()) return node.value
}

const tableParser = parser.configure(tableMarkdown)
const wordParser = unified().use(remarkParse).use(remarkGfm)

/** 编辑器允许空子项和非 1 起始的子列表紧接父项正文，remark 需要一个分隔行。 */
function withListParagraphBreaks(source: string, tree: ReturnType<typeof tableParser.parse>): string {
  const pieces: string[] = []
  let copied = 0
  tree.iterate({ enter(node) {
    if (node.name !== 'OrderedList' && node.name !== 'BulletList') return
    if (node.node.parent?.name !== 'ListItem') return
    const item = node.node.firstChild
    const mark = item?.getChild('ListMark')
    if (!mark) return
    let before = node.node.prevSibling
    while (before?.name === 'QuoteMark') before = before.prevSibling
    if (before?.name !== 'Paragraph') return

    const lineStart = source.lastIndexOf('\n', mark.from - 1) + 1
    if (before.to >= lineStart || !/^[ \t]*\n$/.test(source.slice(before.to, lineStart))) return
    const prefix = source.slice(lineStart, mark.from)
    if (!/^[ \t>]*$/.test(prefix)) return
    const lineEnd = source.indexOf('\n', mark.to)
    const body = source.slice(mark.to, lineEnd === -1 ? source.length : lineEnd)
    const startsAtOne = node.name === 'BulletList' || Number(source.slice(mark.from, mark.to - 1)) === 1
    if (body.trim() && startsAtOne) return

    pieces.push(source.slice(copied, lineStart), prefix.trimEnd(), '\n')
    copied = lineStart
  } })
  return pieces.length ? pieces.join('') + source.slice(copied) : source
}

function offsetNode(node: MarkdownNode, offset: number): void {
  if (node.position) node.position = {
    start: { offset: (node.position.start.offset ?? 0) + offset },
    end: { offset: (node.position.end.offset ?? 0) + offset },
  }
  node.children?.forEach(child => offsetNode(child, offset))
}

/** 普通前缀保持行内语义；骨架同时提供容器和定义上下文，remark 只解析一次。 */
function cellInlines(content: string, context: string, cells: { from: number; to: number }[]): MarkdownNode {
  const offsets: number[] = []
  let length = 0
  const source = cells.map(({ from, to }) => {
    offsets.push(from - length - 2)
    const paragraph = 'x ' + content.slice(from, to) + '\n\n'
    length += paragraph.length
    return paragraph
  }).join('')
  const parsed = wordParser.parse(source + context) as MarkdownNode
  const inlines = new Map<number, MarkdownNode[]>()
  cells.forEach(({ from }, index) => {
    const nodes = parsed.children?.[index]?.children ?? []
    if (nodes[0]?.type === 'text') {
      nodes[0].value = nodes[0].value?.slice(2)
      if (nodes[0].position?.start.offset !== undefined) nodes[0].position.start.offset += 2
      if (!nodes[0].value) nodes.shift()
    }
    nodes.forEach(node => offsetNode(node, offsets[index]))
    inlines.set(from, nodes)
  })
  const tree: MarkdownNode = { type: 'root', children: parsed.children?.slice(cells.length), position: { start: { offset: 0 }, end: { offset: content.length } } }
  tree.children?.forEach(node => offsetNode(node, -length))
  const restore = (node: MarkdownNode) => {
    if (node.type === 'tableCell') {
      let from = node.position!.start.offset!
      if (context[from] === '|') from++
      while (/[ \t]/.test(context[from] ?? '')) from++
      const children = inlines.get(from)
      if (children) node.children = children
    } else node.children?.forEach(restore)
  }
  restore(tree)
  return tree
}

/**
 * 共享解析器决定格线；等长骨架仅让 remark 保留列表、引用和表格容器。
 * 每格随后解析原始行内内容，代码、链接地址和 HTML 属性不会经历第二次分格。
 */
export function parseMarkdownForWord(content: string): MarkdownNode {
  const source = content.replace(/\r\n?/g, '\n')
  const tree = tableParser.parse(source)
  content = withListParagraphBreaks(source, tree)
  if (!content.includes('|')) return wordParser.parse(content) as MarkdownNode
  const cells: { from: number; to: number }[] = []
  const pieces: string[] = []
  let copied = 0
  const tableTree = content === source ? tree : tableParser.parse(content)
  tableTree.iterate({ enter(node) {
    if (node.name !== 'TableCell') return
    const { from, to } = node
    cells.push({ from, to })
    pieces.push(content.slice(copied, from), content.slice(from, to).replace(/[^\r\n]/g, 'x'))
    copied = to
    return false
  } })
  if (!cells.length) return wordParser.parse(content) as MarkdownNode
  return cellInlines(content, pieces.join('') + content.slice(copied), cells)
}
