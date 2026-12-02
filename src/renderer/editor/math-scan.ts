// 公式定界符的扫描：决定「哪一段算公式，哪一段是普通文字」。
//
// 这里只做判定，不画任何东西，也不改任何字节。规则照 Obsidian，保守优先：
// 只有当一对 `$` 能无歧义配对时才认成公式，否则一律当普通字符。
// 保守的代价只是「这段没渲染成公式」，而文本永远安全，所以宁可严。
//
// 为什么不用 `looksLikeLatex()` 那种启发式（旧 math-guard.ts 的做法）：
// 那种做法是先解析成公式、再判定它不像公式、再退回文本。退回的对象是解析后的语法
// 节点，原文里的 `**` 在这条路上已经不存在了，于是用户的加粗标记会丢。而且在树优先
// 架构里，退回还得重新序列化整篇文档，又引出转义和偏移量取字符两个新问题。
// 判定前移到扫描阶段就没有「退回」这回事了。

export interface Excluded {
  from: number
  to: number
}

export interface MathRange {
  from: number
  to: number
  /** 定界符之间的源码。 */
  code: string
  /** 是否独占整行（决定用块级还是行内方式渲染）。 */
  block: boolean
}

const isSpace = (ch: string | undefined): boolean => ch === undefined || /\s/.test(ch)
// 结尾 `$` 后面跟着数字，说明这更可能是「美元 5 元」而不是公式定界符。
// 这一条是拦住 `$349`、`$1,299.99`、`$5 和 $6` 的关键。
const isDigit = (ch: string | undefined): boolean => ch !== undefined && /[0-9０-９]/.test(ch)

/**
 * 把排除区间的字符换成空格，长度与换行结构保持不变。
 * 这样后续扫描的偏移量可以直接当作原文下标使用，不必处处做映射。
 * 代码块、行内代码、属性区里的 `$` 就是这样被自动排除的。
 */
function mask(text: string, excluded: Excluded[]): string {
  if (excluded.length === 0) return text
  // 只替换排除片段，避免把整篇中文文档拆成单字符数组。表格与代码区可能相互包含。
  const parts: string[] = []
  let copied = 0
  for (const { from, to } of [...excluded].sort((a, b) => a.from - b.from)) {
    const start = Math.max(copied, from)
    const end = Math.min(text.length, to)
    if (end <= start) continue
    parts.push(text.slice(copied, start), text.slice(start, end).replace(/[^\n]+/g, run => ' '.repeat(run.length)))
    copied = end
  }
  parts.push(text.slice(copied))
  return parts.join('')
}

/** 从 from 起找下一个未被反斜杠转义的出现位置，找不到返回 -1。 */
function findUnescaped(src: string, needle: string, from: number): number {
  let i = from
  while (i < src.length) {
    if (src[i] === '\\') {
      i += 2
      continue
    }
    if (src.startsWith(needle, i)) return i
    i++
  }
  return -1
}

export function hasMathDelimiter(text: string): boolean {
  return /\$|\\[([]/.test(text)
}

/**
 * 扫描一整篇文本，返回所有公式区间。
 * excluded 里的区间会被当成空白，用于排除代码块与属性区。
 */
export function scanMath(
  text: string, excluded: Excluded[] = [],
): MathRange[] {
  if (!hasMathDelimiter(text)) return []
  const src = mask(text, excluded)
  const out: MathRange[] = []
  const len = src.length
  let i = 0
  let parenEnd: ReturnType<typeof latexEndFinder> | undefined
  let bracketEnd: ReturnType<typeof latexEndFinder> | undefined
  let hasSignal: ReturnType<typeof latexSignalFinder> | undefined

  while (i < len) {
    const ch = src[i]

    // LaTeX 定界符 `\[...\]`（块）与 `\(...\)`（行内）：GPT 等模型默认这样输出
    if (ch === '\\' && (src[i + 1] === '[' || src[i + 1] === '(')) {
      const bracket = src[i + 1] === '['
      const body = i + 2
      const end = bracket ? (bracketEnd ??= latexEndFinder(src, true))(body)
        : (parenEnd ??= latexEndFinder(src, false))(body)
      if (end < len && end !== -1 && (bracket || (!isSpace(src[body]) && !isSpace(src[end - 1]))) &&
          (hasSignal ??= latexSignalFinder(src))(body, end)) {
        out.push({
          from: i,
          to: end + 2,
          code: text.slice(body, end),
          block: bracket && isLineStart(src, i) && isLineEnd(src, end + 1),
        })
        i = end + 2
        continue
      }
    }

    // 反斜杠转义：`\$` 永远只是字面的美元符号，跳过它和它后面的那个字符
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch !== '$') {
      i++
      continue
    }

    // 块公式 `$$...$$`：跨行合法
    if (src[i + 1] === '$') {
      const close = findUnescaped(src, '$$', i + 2)
      if (close !== -1 && close > i + 2) {
        out.push({
          from: i,
          to: close + 2,
          code: text.slice(i + 2, close),
          block: isLineStart(src, i) && isLineEnd(src, close + 1),
        })
        i = close + 2
        continue
      }
      i += 2
      continue
    }

    // 行内公式 `$...$`。开头的 `$` 后面必须紧跟非空白字符
    if (isSpace(src[i + 1])) {
      i++
      continue
    }

    // 第一个 $ 若被转义或不满足闭合条件，后续闭合候选的正文必然含 $，
    // 也会被原有的歧义规则拒绝。无需为每个价格重扫整行。
    let close = -1
    for (let j = i + 1; j < len && src[j] !== '\n'; j++) {
      if (src[j] !== '$') continue
      let slashes = 0
      while (src[j - 1 - slashes] === '\\') slashes++
      if (slashes % 2 === 0 && !isSpace(src[j - 1]) && !isDigit(src[j + 1])) close = j
      break
    }
    if (close === -1) {
      i++
      continue
    }
    out.push({
      from: i,
      to: close + 1,
      code: text.slice(i + 1, close),
      block: isLineStart(src, i) && isLineEnd(src, close),
    })
    i = close + 1
  }

  return out
}

/**
 * 这段看起来真是公式吗。
 * `\[1\]`、`\(a\)` 这类转义括号在学术笔记和 CSV 里很常见，单纯的字母和数字
 * 不能判成公式，否则会误伤普通文字。只认有 LaTeX 命令、上下标、等号、比较号、
 * 花括号或四则运算的内容。
 */
function latexSignalFinder(src: string) {
  const signal = /\\[A-Za-z]|[\^_=<>{}]|\d\s*[+\-*/]\s*\d/g
  let next = -1
  return (from: number, to: number): boolean => {
    if (next < from) {
      signal.lastIndex = from
      next = signal.exec(src)?.index ?? src.length
    }
    // 匹配不会跨过反斜杠加闭括号组成的闭定界符。
    return next < to
  }
}

/** 同类开定界符共用下一处闭定界符或断行屏障，查找总是向前推进。 */
function latexEndFinder(src: string, bracket: boolean) {
  const close = bracket ? '\\]' : '\\)'
  const tokens = /\\[\s\S]?|\n/g
  let stop = -1
  let closed = false
  return (from: number): number => {
    if (stop < from) {
      tokens.lastIndex = from
      stop = src.length
      closed = false
      for (let match = tokens.exec(src); match; match = tokens.exec(src)) {
        if (match[0] === close) {
          stop = match.index
          closed = true
          break
        }
        // 保留既有空行检测的 256 字符窗口和反斜杠跳过规则。
        if (match[0] === '\n' && (!bracket || /^\n[ \t]*\n/.test(src.slice(match.index, match.index + 256)))) {
          stop = match.index
          break
        }
      }
    }
    return closed || stop === src.length ? stop : -1
  }
}

/** pos 之前到行首之间是否只有空白（含 pos 位于行首的情形）。 */
function isLineStart(src: string, pos: number): boolean {
  let i = pos - 1
  while (i >= 0 && src[i] !== '\n') {
    if (!/[ \t]/.test(src[i])) return false
    i--
  }
  return true
}

/** pos 之后到行尾之间是否只有空白（含 pos 位于行尾的情形）。 */
function isLineEnd(src: string, pos: number): boolean {
  let i = pos + 1
  while (i < src.length && src[i] !== '\n') {
    if (!/[ \t]/.test(src[i])) return false
    i++
  }
  return true
}

/** 代码区间：围栏代码块、缩进代码块、行内代码。
 * 名字以实际语法树为准（node_modules/.cache/domcheck 验过）：CM6 的 markdown
 * 解析器不产出 HTMLBlock / HTMLTag 节点，所以不列它们。
 */
const CODE_NODES = new Set(['FencedCode', 'CodeBlock', 'IndentedCode', 'InlineCode'])

/**
 * 从语法树上收出「不是正文」的区间，供 scanMath 排除。
 * tree 传 null 时只排除属性区（没有语法树可用时的降级）。
 */
export function excludedRanges(
  text: string,
  tree: { iterate(spec: { enter: (node: { name: string; from: number; to: number }) => void }): void } | null,
): Excluded[] {
  const out: Excluded[] = []
  const fm = frontmatterRange(text)
  if (fm) out.push(fm)
  tree?.iterate({
    enter: (node) => {
      if (CODE_NODES.has(node.name)) out.push({ from: node.from, to: node.to })
    },
  })
  return out
}

/**
 * 像 `key: value` 的一行。键按 YAML 1.2 认：Unicode 合法（中文键很常见），
 * 引号包起来也合法。值那侧故意放宽：空值、块标量、行内值都算，因为这里只决定
 * 这块要不要当成属性区收起来，不判断 YAML 本身写得对不对。
 */
const MAPPING_ENTRY =
  /^[ \t]*(?:[\p{L}\p{N}_][\p{L}\p{N}_.-]*|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')[ \t]*:([ \t]|$)/mu

/**
 * 文件开头的属性区（frontmatter）区间。
 * 它不是正文，里面的 `$`、`*`、`=` 都只是 YAML 的普通字符，不该被渲染。
 */
export function frontmatterRange(text: string): Excluded | null {
  if (!text.startsWith('---')) return null
  const firstLineEnd = text.indexOf('\n')
  if (firstLineEnd === -1) return null
  if (text.slice(0, firstLineEnd).trim() !== '---') return null

  const rest = text.slice(firstLineEnd + 1)
  const closeRe = /^(?:---|\.\.\.)[ \t]*$/m
  const match = closeRe.exec(rest)
  if (!match) return null
  // 属性区若没有一行像 `key:` 的映射项，说明开头那行 `---` 更可能是分隔线
  const body = rest.slice(0, match.index)
  if (!MAPPING_ENTRY.test(body)) return null

  return { from: 0, to: firstLineEnd + 1 + match.index + match[0].length }
}
