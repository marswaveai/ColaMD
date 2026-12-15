// Paints the first frame in the saved theme.
//
// index.html loads this as the first thing inside <body>, as a classic script so
// the parser waits for it and nothing is painted before it runs. Without it the
// window opens on the light :root palette and switches only when init() has made
// its IPC round trips and called applyTheme(), which shows as a white flash on
// every theme that is not white (elegant, sepia, the dark themes).
//
// It only adds the class applyTheme() is about to add; applyTheme() clears and
// sets it again, so nothing is left behind. A custom theme keeps the old start:
// its stylesheet has to come over IPC first, and the custom class without it
// would paint a half-styled window. The list mirrors the themes map in
// themes/theme-manager.ts (scripts/check-invariants.mjs keeps the two in step),
// and anything else falls back to elegant, the same as loadSavedTheme().
// It is a separate file, not an inline script, because the CSP allows only
// scripts from 'self'.
;(function () {
  var themes = ['light', 'dark', 'elegant', 'sepia', 'notion', 'bear', 'writer', 'solarized-dark', 'nord', 'gruvbox', 'dracula', 'midnight']
  var saved = null
  try {
    saved = localStorage.getItem('colamd-theme')
  } catch (e) {
    // Storage unavailable: start on the default, as loadSavedTheme() would.
  }
  if (saved && saved.indexOf('custom:') === 0) return
  var name = saved && themes.indexOf(saved) !== -1 ? saved : 'elegant'
  document.body.classList.add('theme-' + name)
})()
