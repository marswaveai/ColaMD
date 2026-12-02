import { decodeString } from 'micromark-util-decode-string'

/** 接收 Markdown 的 URL 节点原文。先去语法外壳，再按 CommonMark 解码一次。 */
export function parseLinkDestination(raw: string): string {
  const value = raw.startsWith('<') && raw.endsWith('>') ? raw.slice(1, -1) : raw
  return /[\\&]/.test(value) ? decodeString(value) : value
}
