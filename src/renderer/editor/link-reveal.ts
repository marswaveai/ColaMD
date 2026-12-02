// 富文本里「编辑链接」：只把这一条链接临时露成源码 `[文字](网址)`，网址选中，直接输入就能改。
// 光标离开这条链接就收回去，渲染模式其余时候仍不露源码。

import { StateEffect, StateField, type EditorState } from '@codemirror/state'

export interface RevealedLink {
  from: number
  to: number
}

export const revealLinkEffect = StateEffect.define<RevealedLink>()

export const revealedLinkField = StateField.define<RevealedLink | null>({
  create: () => null,
  update(value, tr) {
    // 在网址两头输入时链接跟着变长
    if (value && tr.docChanged) value = { from: tr.changes.mapPos(value.from, -1), to: tr.changes.mapPos(value.to, 1) }
    for (const effect of tr.effects) if (effect.is(revealLinkEffect)) value = effect.value
    if (!value) return null
    const { from, to } = tr.state.selection.main
    return from < value.from || to > value.to ? null : value
  },
})

/** 这段链接现在是否露着源码。 */
export function linkRevealed(state: EditorState, from: number, to: number): boolean {
  const value = state.field(revealedLinkField, false)
  return !!value && value.from <= from && to <= value.to
}
