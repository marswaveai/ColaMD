// 「插入 → 图片…」选中的文件，写进 Markdown 的地址（#163）。
//
// 地址只在这里编码一次：能相对当前文档就写相对路径，否则写绝对地址。
// Windows 的绝对路径 `D:\photos\a.png` 不能原样写成 `D:/photos/a.png`——按网址解析，`d:` 会被当成协议名，
// 图片加载不出来。它在别的盘（`relative()` 给出的仍是绝对路径）或文档还没保存时，写成 `file:///D:/…`。

/** 只用到的那几个路径函数，传 path.win32 或 path.posix（主进程传当前平台的 path）。 */
export interface ImagePathApi {
  sep: string
  dirname(path: string): string
  relative(from: string, to: string): string
  isAbsolute(path: string): boolean
}

/**
 * 一段路径（文件名或目录名）里会被网址或 Markdown 语法误读的字符：# ? 是片段和查询，% 是转义，
 * 空白、尖括号、括号会截断 `![](…)`，`:` 会让 `http:plot.png` 被当成协议，`\` 会被当成目录分隔符，`&` 会和后面的字组成字符实体（`a&amp;.png` 读成 `a&.png`）。
 */
function encodeSegment(segment: string): string {
  return segment.replace(/[\s<>()#?%:\\&]/g, character =>
    encodeURIComponent(character).replace(/[()]/g, c => (c === '(' ? '%28' : '%29')))
}

export function markdownImageUrl(picked: string, docPath: string | null, path: ImagePathApi): string {
  if (docPath) {
    const rel = path.relative(path.dirname(docPath), picked)
    if (rel && !path.isAbsolute(rel)) return rel.split(path.sep).map(encodeSegment).join('/')
  }
  if (path.sep === '/') return picked.split('/').map(encodeSegment).join('/')
  const parts = picked.split(/[\\/]+/)
  // UNC：\\server\share\a.png → file://server/share/a.png
  if (/^[\\/]{2}[^\\/]/.test(picked)) return `file://${parts.filter(Boolean).map(encodeSegment).join('/')}`
  // 盘符 `D:` 的冒号是文件网址的一部分，不编码
  const [drive, ...rest] = parts
  return `file:///${drive}/${rest.map(encodeSegment).join('/')}`
}
