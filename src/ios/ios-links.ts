// Links on a phone: what the link sheet edits, and how a link is opened.
//
// The desktop opens a link with ⌘-click; a finger has no ⌘. Two gestures instead:
//   · reading (keyboard down): a tap on a link opens it, the way Bear and Obsidian
//     mobile do. The tap is consumed, so no caret lands and no keyboard rises;
//   · writing (caret in the page): a tap places the caret as usual, and while the
//     caret sits in a link a small 「打开」 chip floats under it.
// Either way the page only names the destination (notify openLink); the host
// decides: web and mail links leave the app, a relative .md opens in ColaMD.

import { syntaxTree } from '@codemirror/language'
import type { EditorState } from '@codemirror/state'
import type { EditorView, ViewUpdate } from '@codemirror/view'
import type { SyntaxNode } from '@lezer/common'

export interface LinkSpan {
  from: number
  to: number
  /** The label's range inside the link. */
  labelFrom: number
  labelTo: number
  label: string
  href: string
}

/** The inline `[label](href)` around `pos` in the rendered view's document. */
export function linkAt(state: EditorState, pos: number): LinkSpan | null {
  for (const side of [-1, 1] as const) {
    for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, side); node; node = node.parent) {
      if (node.name !== 'Link') continue
      const url = node.getChild('URL')
      if (!url) return null
      const cut = state.sliceDoc(node.from, url.from).lastIndexOf('](')
      if (cut < 1) return null
      return {
        from: node.from,
        to: node.to,
        labelFrom: node.from + 1,
        labelTo: node.from + cut,
        label: state.sliceDoc(node.from + 1, node.from + cut),
        href: state.sliceDoc(url.from, url.to),
      }
    }
  }
  return null
}

/** The same for the source textarea: a `[label](href)` on the caret's line that covers it. */
export function linkInText(text: string, pos: number): LinkSpan | null {
  const lineFrom = text.lastIndexOf('\n', pos - 1) + 1
  let lineTo = text.indexOf('\n', pos)
  if (lineTo < 0) lineTo = text.length
  const line = text.slice(lineFrom, lineTo)
  // No lookbehind (iOS 16.0 WebKit has none): the character before `[` is matched instead.
  const re = /(^|[^!])\[([^\]\n]*)\]\(([^)\s]+)\)/g
  for (let match = re.exec(line); match; match = re.exec(line)) {
    const from = lineFrom + match.index + match[1].length
    const to = lineFrom + match.index + match[0].length
    if (pos < from || pos > to) continue
    return { from, to, labelFrom: from + 1, labelTo: from + 1 + match[2].length, label: match[2], href: match[3] }
  }
  return null
}

function displayName(href: string): string {
  if (/^(?:https?:)?\/\//i.test(href)) {
    try { return new URL(href, 'https://x.invalid').host } catch { return href }
  }
  if (/^mailto:/i.test(href)) return href.slice(7)
  const path = href.split(/[?#]/)[0]
  const last = path.split('/').filter(Boolean).pop() ?? path
  try { return decodeURIComponent(last) } catch { return last }
}

function zh(): boolean {
  return (navigator.language || '').toLowerCase().startsWith('zh')
}

/**
 * The chip under a link while the caret is in it. Never takes focus: it eats its
 * own pointer events, so the caret and an open IME composition stay put.
 */
export class LinkChip {
  private el: HTMLButtonElement
  private href = ''
  private lastFire = 0

  constructor(private readonly open: (href: string) => void) {
    const el = document.createElement('button')
    el.type = 'button'
    el.className = 'ios-link-chip'
    el.setAttribute('aria-hidden', 'true')
    el.tabIndex = -1
    el.hidden = true
    const fire = (event: Event) => {
      event.preventDefault()
      event.stopPropagation()
      const now = Date.now()
      if (now - this.lastFire < 400 || !this.href) return
      this.lastFire = now
      this.open(this.href)
    }
    el.addEventListener('mousedown', (event) => event.preventDefault())
    el.addEventListener('touchstart', (event) => event.preventDefault(), { passive: false })
    el.addEventListener('touchend', fire, { passive: false })
    el.addEventListener('click', fire)
    document.body.appendChild(el)
    this.el = el
  }

  hide(): void {
    this.el.hidden = true
    this.href = ''
  }

  /** Show under `link` if the view has the caret in it; otherwise hide. */
  sync(view: EditorView, link: LinkSpan | null): void {
    if (!link || !view.hasFocus || !link.href || link.href.startsWith('#')) { this.hide(); return }
    const start = view.coordsAtPos(link.labelFrom, 1)
    const end = view.coordsAtPos(link.labelTo, -1)
    if (!start || !end) { this.hide(); return }
    this.href = link.href
    this.el.textContent = `${zh() ? '打开' : 'Open'} ${displayName(link.href)} ↗`
    this.el.hidden = false
    const width = this.el.offsetWidth
    const margin = 12
    const left = Math.max(margin, Math.min(window.innerWidth - width - margin, start.left))
    const region = document.getElementById('editor-region')?.getBoundingClientRect()
    const bottomLimit = region ? region.bottom : window.innerHeight
    // Under the link if there is room above the keyboard, else over it.
    let top = Math.max(start.bottom, end.bottom) + 6
    if (top + 34 > bottomLimit) top = Math.min(start.top, end.top) - 34 - 6
    this.el.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`
  }
}

/**
 * Reading-mode taps on a link open it. The decision is taken at touchstart (was
 * the page holding the caret?) and carried out by whichever end of the tap WebKit
 * delivers:
 * - touchend, followed on the touched element itself (the editor may redraw the
 *   link's span while the finger is down; a touch's later events go only to the
 *   original element);
 * - the compatibility mouse events: WebKit often skips touchend for a quick tap and
 *   sends mousedown → click instead. mousedown's default is cancelled so the editor
 *   neither takes focus nor moves the caret; click opens.
 */
export function installTapToOpen(root: HTMLElement, isEditing: () => boolean, open: (href: string) => void): void {
  let pending: { href: string; at: number } | null = null
  const hrefOf = (target: EventTarget | null): string | null => {
    if (!(target instanceof Element)) return null
    const marked = target.closest('[data-href]')
    return marked ? marked.getAttribute('data-href') : null
  }
  const fresh = (): boolean => pending !== null && Date.now() - pending.at < 1000
  const fire = (event: Event): void => {
    const href = pending?.href
    pending = null
    event.preventDefault()
    event.stopPropagation()
    if (href) open(href)
  }

  root.addEventListener('touchstart', (event) => {
    pending = null
    if (event.touches.length !== 1 || isEditing()) return
    const href = hrefOf(event.target)
    // In-document anchors are the core's (editor.ts jumps to the heading on click).
    if (!href || href.startsWith('#')) return
    const target = event.target as Element
    const start = event.touches[0]
    const tap = { href, at: Date.now() }
    pending = tap
    const stop = (): void => {
      target.removeEventListener('touchmove', onMove)
      target.removeEventListener('touchend', onEnd)
      target.removeEventListener('touchcancel', onCancel)
    }
    const onMove = (move: Event): void => {
      const touch = (move as TouchEvent).touches[0]
      if (touch && Math.hypot(touch.clientX - start.clientX, touch.clientY - start.clientY) > 10) {
        if (pending === tap) pending = null
        stop()
      }
    }
    const onEnd = (end: Event): void => {
      stop()
      if (pending === tap && fresh()) fire(end)
    }
    const onCancel = (): void => {
      stop()
      if (pending === tap) pending = null
    }
    target.addEventListener('touchmove', onMove, { passive: true })
    target.addEventListener('touchend', onEnd, { passive: false })
    target.addEventListener('touchcancel', onCancel, { passive: true })
  }, { capture: true, passive: true })

  root.addEventListener('mousedown', (event) => {
    if (!fresh() || hrefOf(event.target) !== pending?.href) return
    event.preventDefault()
    event.stopPropagation()
  }, { capture: true })
  root.addEventListener('mouseup', (event) => {
    if (fresh() && hrefOf(event.target) === pending?.href) event.stopPropagation()
  }, { capture: true })
  root.addEventListener('click', (event) => {
    if (!fresh() || hrefOf(event.target) !== pending?.href) return
    fire(event)
  }, { capture: true })
}

/** Selection facts the native bar shows (active heading chip, code key state, link key). */
export interface SelectionContext {
  heading: number
  code: boolean
  link: boolean
}

export function contextKey(context: SelectionContext): string {
  return `${context.heading}/${context.code ? 1 : 0}/${context.link ? 1 : 0}`
}

export function onSelectionUpdate(update: ViewUpdate): boolean {
  return update.selectionSet || update.docChanged || update.focusChanged
}
