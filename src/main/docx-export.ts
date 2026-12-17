import { nativeImage, type NativeImage } from 'electron'
import { basename, extname } from 'path'
import { fileURLToPath, pathToFileURL } from 'url'
import { resolveImageUrl } from '../shared/resolve-image-url'
import { mermaidCode, parseMarkdownForWord, type MarkdownNode } from '../shared/markdown-for-word'
import {
  AlignmentType,
  Document,
  ExternalHyperlink,
  HeadingLevel,
  ImageRun,
  Packer,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  Tab,
  TextRun,
  WidthType,
  sectionMarginDefaults,
  sectionPageSizeDefaults,
  type ParagraphChild,
} from 'docx'

export interface DocxExportInput {
  content: string
  sourcePath: string | null
  // Mermaid code block text -> PNG data URL drawn by the renderer.
  images?: Record<string, string>
}

/**
 * 代码用的字体。
 *
 * 以前写死 `font: 'Menlo'`：Menlo 是 macOS 的字体，Windows 上没有。docx 会把这个
 * 字符串同时写进 `w:rFonts` 的 ascii / hAnsi / cs / eastAsia 四个槽位，Word 找不到
 * 字体就整段替换，代码块在 Windows 上直接变成 ♣ ○ ◇ 这种符号乱码（#202 报的）。
 * eastAsia 单独给一个中文字体，代码里的中文注释才不会是乱码里混着方框。
 */
const CODE_FONT = process.platform === 'darwin'
  ? { ascii: 'Menlo', hAnsi: 'Menlo', cs: 'Menlo', eastAsia: 'PingFang SC' }
  : process.platform === 'win32'
    ? { ascii: 'Consolas', hAnsi: 'Consolas', cs: 'Consolas', eastAsia: 'Microsoft YaHei' }
    : { ascii: 'DejaVu Sans Mono', hAnsi: 'DejaVu Sans Mono', cs: 'DejaVu Sans Mono', eastAsia: 'Noto Sans CJK SC' }

const CODE_SIZE = 18
const CODE_TAB_SIZE = 2
const TEXT_WIDTH = sectionPageSizeDefaults.WIDTH - sectionMarginDefaults.LEFT - sectionMarginDefaults.RIGHT
// Shrinking the content column to make every level distinct eventually clips text.
const MAX_BLOCK_INDENT = Math.floor(TEXT_WIDTH / 2)
const TWIPS_PER_PIXEL = 15

/**
 * 代码块的每一行都要自己一个 run，行间用 `<w:br/>`。
 *
 * OOXML 里 `<w:t>` 内部的 `\n` 不产生换行，把整段代码塞进一个 TextRun，导出后只会
 * 剩下 Word 的自动折行（#202 的第 2 条）。空行也要留一个 break，不然空行会被吃掉。
 */
function codeRuns(value: string): ParagraphChild[] {
  const lines = value.replace(/\n+$/, '').split('\n')
  const runs: ParagraphChild[] = []
  lines.forEach((line, index) => {
    if (index > 0) runs.push(new TextRun({ break: 1, font: CODE_FONT, size: CODE_SIZE }))
    if (line !== '') runs.push(new TextRun({ text: expandCodeTabs(line), font: CODE_FONT, size: CODE_SIZE, noProof: true }))
  })
  return runs.length > 0 ? runs : [new TextRun({ text: '', font: CODE_FONT, size: CODE_SIZE })]
}

/**
 * 代码的制表符按 2 列展开成空格，与编辑器里的宽度一致。
 * Word 的制表位按页面固定间距，等宽字体下会和用空格缩进的行对不齐。
 */
function expandCodeTabs(line: string): string {
  let column = 0
  return line.replace(/\t|[^\t]+/g, part => {
    if (part !== '\t') {
      column += part.length
      return part
    }
    const width = CODE_TAB_SIZE - (column % CODE_TAB_SIZE)
    column += width
    return ' '.repeat(width)
  })
}

/**
 * 正文里的制表符写成 Word 的制表位：`<w:t>` 里的制表符字符 Word 只当普通空白。
 * 行首制表符前那个零宽保护字符只为了不让 Markdown 把这一行当成缩进代码块，不进文档。
 */
function textChildren(value: string): (string | Tab)[] {
  return value.replace(/\u200b(?=\t)/g, '').split('\t').flatMap((part, index) => index === 0 ? [part] : [new Tab(), part])
    .filter(part => part !== '')
}

function headingForDepth(depth: number): (typeof HeadingLevel)[keyof typeof HeadingLevel] {
  const headings = [
    HeadingLevel.HEADING_1,
    HeadingLevel.HEADING_2,
    HeadingLevel.HEADING_3,
    HeadingLevel.HEADING_4,
    HeadingLevel.HEADING_5,
    HeadingLevel.HEADING_6,
  ]
  return headings[Math.max(0, Math.min(5, depth - 1))] as (typeof HeadingLevel)[keyof typeof HeadingLevel]
}

function textContent(node: MarkdownNode): string {
  if (node.type === 'text' || node.type === 'inlineCode' || node.type === 'code') return node.value ?? ''
  if (node.type === 'break') return '\n'
  return node.children?.map(textContent).join('') ?? ''
}

function inlineRuns(nodes: MarkdownNode[] | undefined, style: { bold?: boolean; italics?: boolean; strike?: boolean } = {}): ParagraphChild[] {
  if (!nodes) return []
  const runs: ParagraphChild[] = []
  for (const node of nodes) {
    if (node.type === 'text') {
      runs.push(new TextRun({ children: textChildren(node.value ?? ''), ...style }))
    } else if (node.type === 'break' || (node.type === 'html' && /^<br\s*\/?>$/i.test(node.value ?? ''))) {
      runs.push(new TextRun({ break: 1, ...style }))
    } else if (node.type === 'inlineCode') {
      runs.push(new TextRun({ ...style, text: node.value ?? '', font: CODE_FONT, size: CODE_SIZE, shading: { fill: 'F1F3F5' }, noProof: true }))
    } else if (node.type === 'strong') {
      runs.push(...inlineRuns(node.children, { ...style, bold: true }))
    } else if (node.type === 'emphasis') {
      runs.push(...inlineRuns(node.children, { ...style, italics: true }))
    } else if (node.type === 'delete') {
      runs.push(...inlineRuns(node.children, { ...style, strike: true }))
    } else if (node.type === 'link' && node.url) {
      runs.push(new ExternalHyperlink({ link: node.url, children: inlineRuns(node.children, style) }))
    } else if (node.type === 'image') {
      runs.push(new TextRun({ ...style, text: node.alt ? `[${node.alt}]` : '[image]', italics: true }))
    } else {
      runs.push(...inlineRuns(node.children, style))
    }
  }
  return runs
}

function imagePath(url: string, sourcePath: string | null): string | null {
  // remark 已完成 Markdown 转义。与渲染共用图片地址解析，再还原本地路径。
  const base = sourcePath ? pathToFileURL(sourcePath).href : url.startsWith('/') ? 'file:///' : null
  const resolved = resolveImageUrl(url, base)
  try {
    return /^file:/i.test(resolved) ? fileURLToPath(resolved) : null
  } catch {
    return null
  }
}

function imageRun(image: NativeImage | null, indent: number): ImageRun | null {
  if (!image || image.isEmpty()) return null

  const size = image.getSize()
  const width = (TEXT_WIDTH - indent) / TWIPS_PER_PIXEL
  const scale = Math.min(1, 560 / size.width, width / size.width, 420 / size.height)
  return new ImageRun({
    type: 'png',
    data: image.toPNG(),
    transformation: { width: Math.max(1, Math.round(size.width * scale)), height: Math.max(1, Math.round(size.height * scale)) },
  })
}

function imageForNode(node: MarkdownNode, sourcePath: string | null, indent: number): ParagraphChild {
  const path = node.url ? imagePath(node.url, sourcePath) : null
  const run = imageRun(path ? nativeImage.createFromPath(path) : null, indent)
  return run ?? new TextRun({ text: node.alt ? `[${node.alt}]` : '[image]', italics: true })
}

function standaloneImage(paragraph: MarkdownNode | undefined): MarkdownNode | undefined {
  const children = paragraph?.children
  return children?.length === 1 && children[0].type === 'image' ? children[0] : undefined
}

function tableForNode(node: MarkdownNode, indent: number): Table {
  // 缩进和表宽共用正文列，避免容器内表格伸进右页边距。
  return new Table({
    width: indent
      ? { size: TEXT_WIDTH - indent, type: WidthType.DXA }
      : { size: 100, type: WidthType.PERCENTAGE },
    ...(indent ? { indent: { size: indent, type: WidthType.DXA } } : {}),
    // 首行是表头：加粗，并标成 Word 的标题行，长表跨页时每页重复。
    rows: (node.children ?? []).map((row, index) => new TableRow({
      tableHeader: index === 0,
      children: Array.from({ length: node.children?.[0]?.children?.length ?? 0 }, (_, column) => new TableCell({
        children: [new Paragraph({ children: inlineRuns(row.children?.[column]?.children, index === 0 ? { bold: true } : {}) })],
      })),
    })),
  })
}

function blockNodes(nodes: MarkdownNode[] | undefined, sourcePath: string | null, images?: Record<string, string>, listDepth = 0, quoteDepth = 0): Array<Paragraph | Table> {
  if (!nodes) return []
  const output: Array<Paragraph | Table> = []
  const nestingIndent = quoteDepth * 720 + listDepth * 360
  const indent = Math.min(nestingIndent, MAX_BLOCK_INDENT)
  const quoteBorder = { color: 'AEB7C2', space: 8, style: 'single' as const, size: 12 }
  const layout = {
    ...(indent ? { indent: { left: indent } } : {}),
    ...(quoteDepth ? { border: { left: quoteBorder } } : {}),
  }
  const textStyle = quoteDepth ? { italics: true } : {}
  for (const node of nodes) {
    if (node.type === 'heading') {
      output.push(new Paragraph({ ...layout, heading: headingForDepth(node.depth ?? 1), children: inlineRuns(node.children, textStyle) }))
    } else if (node.type === 'paragraph' || node.type === 'image') {
      const image = node.type === 'image' ? node : standaloneImage(node)
      if (image) {
        output.push(new Paragraph({
          ...layout,
          children: [imageForNode(image, sourcePath, indent)],
        }))
      } else {
        output.push(new Paragraph({ ...layout, children: inlineRuns(node.children, textStyle), spacing: { after: 120 } }))
      }
    } else if (node.type === 'blockquote') {
      output.push(...blockNodes(node.children, sourcePath, images, listDepth, quoteDepth + 1))
    } else if (node.type === 'code') {
      const code = mermaidCode(node)
      const png = code && images && Object.hasOwn(images, code) ? images[code] : undefined
      const diagram = png ? imageRun(nativeImage.createFromDataURL(png), indent) : null
      if (diagram) {
        output.push(new Paragraph({ ...layout, children: [diagram] }))
        continue
      }
      // 显式左对齐：不写的话继承默认样式，默认是两端对齐时每一行都会被拉满行宽，
      // 键留在左边、值被顶到右边（#202 的第 3 条）。
      output.push(new Paragraph({
        ...layout,
        children: codeRuns(node.value ?? ''),
        alignment: AlignmentType.LEFT,
        shading: { fill: 'F6F7F9' },
        spacing: { before: 120, after: 120, line: 240 },
        border: {
          top: { color: 'E3E8EE', space: 4, style: 'single', size: 4 },
          bottom: { color: 'E3E8EE', space: 4, style: 'single', size: 4 },
          left: quoteDepth ? quoteBorder : { color: 'E3E8EE', space: 4, style: 'single', size: 4 },
          right: { color: 'E3E8EE', space: 4, style: 'single', size: 4 },
        },
      }))
    } else if (node.type === 'list') {
      const start = node.start ?? 1
      for (const [index, item] of (node.children ?? []).entries()) {
        // 只有开头那块是段落时才并进符号行；`- | A |` 这类以表格、代码、引用开头的项，
        // 符号单独一行，后面的段落按原顺序跟在它们后面，不能被提到前面去。
        const first = item.children?.[0]?.type === 'paragraph' ? item.children[0] : undefined
        const prefix = node.ordered ? `${start + index}. ` : '• '
        const itemIndent = Math.min(nestingIndent + 360, MAX_BLOCK_INDENT)
        const image = standaloneImage(first)
        const runs = image ? [imageForNode(image, sourcePath, itemIndent)] : inlineRuns(first?.children, textStyle)
        output.push(new Paragraph({
          ...layout,
          children: [new TextRun({ text: prefix }), ...runs],
          indent: { left: itemIndent, hanging: 240 },
          spacing: { after: 60 },
        }))
        output.push(...blockNodes(item.children?.slice(first ? 1 : 0), sourcePath, images, listDepth + 1, quoteDepth))
      }
    } else if (node.type === 'table') {
      output.push(tableForNode(node, indent))
    } else if (node.type === 'thematicBreak') {
      output.push(new Paragraph({ ...layout, border: { ...layout.border, bottom: { color: 'AEB7C2', space: 1, style: 'single', size: 6 } } }))
    } else if (node.type === 'html') {
      output.push(new Paragraph({ ...layout, children: [new TextRun({ text: node.value ?? '' })] }))
    } else if (node.type === 'footnoteDefinition') {
      output.push(new Paragraph({ ...layout, children: [new TextRun({ text: textContent(node), size: 18, color: '667085' })] }))
    } else {
      output.push(...blockNodes(node.children, sourcePath, images, listDepth, quoteDepth))
    }
  }
  return output
}

export async function markdownToDocx(input: DocxExportInput): Promise<Buffer> {
  const tree = parseMarkdownForWord(input.content)
  const document = new Document({
    creator: 'ColaMD',
    title: input.sourcePath ? basename(input.sourcePath, extname(input.sourcePath)) : 'Untitled',
    sections: [{ children: blockNodes(tree.children, input.sourcePath, input.images) }],
  })
  return Packer.toBuffer(document)
}
