/** 将已解码 Markdown 转义的图片目标相对文档 URL 解析。渲染与 Word 导出共用。 */
export function resolveImageUrl(value: string, base: string | null): string {
  try {
    const drive = /^[a-z]:[\\/]/i.test(value)
    const unc = /^\\\\[^\\/]/.test(value)
    if (!drive && /^[a-z][a-z\d+.-]*:/i.test(value)) return value
    if (!base && !drive && !unc && !value.startsWith('/')) return value

    const local = !base || /^file:/i.test(base)
    const absolute = drive || unc || (local && value.startsWith('/'))
    // 插图写进去的地址已经编码（含合法 %xx），按网址读；旧文档里手写的绝对路径
    // 可能带字面的 # ? 或不成对的 %，按文件名读
    const native = absolute && (hasInvalidEscape(value) || (/[#?]/.test(value) && !value.includes('%')))
    let path = value.replaceAll('\\', '/')
    if (native) path = path.replace(/[#?%]/g, character => encodeURIComponent(character))

    if (drive) return new URL('file:///' + path).href
    if (unc) return new URL('file:' + path).href
    return base ? new URL(path, base).href : native ? path : value
  } catch {
    return value
  }
}

function hasInvalidEscape(value: string): boolean {
  if (!value.includes('%')) return false
  try {
    decodeURIComponent(value)
    return false
  } catch {
    return true
  }
}
