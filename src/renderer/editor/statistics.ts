import type { Text } from '@codemirror/state'

interface Statistics {
  characters: number
  tokens: number
  paragraphs: number
  firstLineHasText: boolean
  lastLineHasText: boolean
}

// CodeMirror 的子树以换行分隔。字符和词可以相加，两个相邻的非空行跨树时同属一段。
// 只记不可变 Text 的数字摘要，未改动的子树可复用，关闭文档后不保留正文。
const counts = new WeakMap<Text, Statistics>()

function countString(text: string): Statistics {
  const tokens = text.match(/[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]|[A-Za-z]+(?:['’\\-][A-Za-z]+)*|\d+(?:[.,]\d+)*/g)
  const lines = text.split(/\r\n?|\n/)
  let paragraphs = 0, lastLineHasText = false
  for (const line of lines) {
    const hasText = /\S/.test(line)
    if (hasText && !lastLineHasText) paragraphs++
    lastLineHasText = hasText
  }
  return {
    characters: text.replace(/\s/g, '').length,
    tokens: tokens?.length ?? 0,
    paragraphs,
    firstLineHasText: /\S/.test(lines[0]),
    lastLineHasText,
  }
}

export function documentStats(doc: Text | string): Statistics {
  if (typeof doc === 'string') return countString(doc)
  const cached = counts.get(doc)
  if (cached) return cached
  if (!doc.children) {
    const stats = countString(doc.toString())
    counts.set(doc, stats)
    return stats
  }
  const total = { ...documentStats(doc.children[0]) }
  for (let i = 1; i < doc.children.length; i++) {
    const part = documentStats(doc.children[i])
    total.characters += part.characters
    total.tokens += part.tokens
    total.paragraphs += part.paragraphs
    if (total.lastLineHasText && part.firstLineHasText) total.paragraphs--
    total.lastLineHasText = part.lastLineHasText
  }
  counts.set(doc, total)
  return total
}
