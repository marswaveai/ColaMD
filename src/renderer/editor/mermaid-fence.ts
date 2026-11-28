import type { SyntaxNode } from '@lezer/common'

/** CodeText 去掉了容器标记和围栏缩进，保留图表内容原有的换行。 */
export function mermaidFenceBody(node: SyntaxNode, read: (from: number, to: number) => string): string | null {
  const info = node.getChild('CodeInfo')
  if (!info || read(info.from, info.to).trim() !== 'mermaid') return null
  const code = node.getChildren('CodeText').map(part => read(part.from, part.to)).join('')
  return code.trim() ? code : null
}
