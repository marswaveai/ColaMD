// Mermaid diagrams for the Word export.
//
// Word is a white page, so every diagram that goes into a .docx is rendered
// again with a light palette inlined into the SVG, even when the app is in a dark
// theme. The
// SVG on screen is deliberately not reused: it may belong to a dark theme, and
// in source mode (or on a block whose source is open for editing) there is no
// SVG on screen at all, yet the export can still draw one.
//
// Keep the source untouched. The Word exporter places the PNG at the existing
// code block, so rendering a diagram preserves all Markdown block boundaries.

import type { MarkdownNode } from '../../shared/markdown-for-word'
import { renderMermaid } from './mermaid-bridge'

export interface WordExportPayload {
  content: string
  images: Record<string, string>
}

// Mermaid gives the SVG a viewBox and often a `width="100%"` style, which an
// <img> cannot size from. Pin the natural size on a copy before serialising.
async function diagramPNG(code: string): Promise<string | null> {
  const svg = await renderMermaid(code, { print: true })
  const root = new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement
  if (!root || root.nodeName !== 'svg') return null

  const viewBox = (root.getAttribute('viewBox') ?? '').trim().split(/[\s,]+/).map(Number)
  const width = viewBox.length === 4 && viewBox.every(Number.isFinite)
    ? viewBox[2]
    : Number.parseFloat(root.getAttribute('width') ?? '')
  const height = viewBox.length === 4 && viewBox.every(Number.isFinite)
    ? viewBox[3]
    : Number.parseFloat(root.getAttribute('height') ?? '')
  if (!(width > 0) || !(height > 0)) return null

  root.setAttribute('width', String(width))
  root.setAttribute('height', String(height))
  root.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
  const source = new XMLSerializer().serializeToString(root)

  const image = new Image()
  const decoded = new Promise<boolean>((resolve) => {
    image.onload = () => resolve(true)
    image.onerror = () => resolve(false)
  })
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(source)}`
  if (!(await decoded)) return null

  // Twice the natural size: the docx scales the image down to fit the page, and
  // the extra pixels are what keep the labels sharp in print.
  const scale = 2
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(width * scale))
  canvas.height = Math.max(1, Math.round(height * scale))
  const context = canvas.getContext('2d')
  if (!context) return null
  context.fillStyle = '#ffffff'
  context.fillRect(0, 0, canvas.width, canvas.height)
  context.drawImage(image, 0, 0, canvas.width, canvas.height)
  return canvas.toDataURL('image/png')
}

export async function markdownForWord(content: string): Promise<WordExportPayload> {
  const images: Record<string, string> = Object.create(null)
  if (!content.includes('mermaid')) return { content, images }

  const { mermaidCode, parseMarkdownForWord } = await import('../../shared/markdown-for-word')
  const diagrams = new Set<string>()
  const collect = (node: MarkdownNode) => {
    const code = mermaidCode(node)
    if (code) diagrams.add(code)
    node.children?.forEach(collect)
  }
  collect(parseMarkdownForWord(content))
  for (const code of diagrams) {
    const png = await diagramPNG(code).catch(() => null)
    if (png) images[code] = png
  }
  return { content, images }
}
