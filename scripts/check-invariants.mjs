#!/usr/bin/env node
// 把原先写在 AGENT.md / PRINCIPLES.md / design.md / docs/*.md 里的可判定硬约束转成可执行检查。
// 纯 Node，毫秒级跑完，接入 PR CI（.github/workflows/ci.yml）。

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function read(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8')
}

function listFiles(relDir, predicate) {
  const dir = path.join(ROOT, relDir)
  if (!fs.existsSync(dir)) return []
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = path.join(relDir, entry.name)
    if (entry.isDirectory()) out.push(...listFiles(rel, predicate))
    else if (!predicate || predicate(rel)) out.push(rel)
  }
  return out
}

const checks = []
function check(name, fn) {
  checks.push({ name, fn })
}

// 1. 顶行高度三处基准一致（design.md：主进程、base.css、index.html 必须同步）
check('顶行高度三处基准一致 (TITLEBAR_HEIGHT / --chrome-row-height / #titlebar)', () => {
  const mainTs = read('src/main/index.ts')
  const baseCss = read('src/renderer/themes/base.css')
  const indexHtml = read('src/renderer/index.html')

  const mMain = mainTs.match(/const\s+TITLEBAR_HEIGHT\s*=\s*(\d+)/)
  const mCss = baseCss.match(/--chrome-row-height:\s*(\d+)px/)
  const mHtml = indexHtml.match(/#titlebar\s*\{[^}]*height:\s*(\d+)px/)

  assert.ok(mMain, 'src/main/index.ts missing TITLEBAR_HEIGHT')
  assert.ok(mCss, 'src/renderer/themes/base.css missing --chrome-row-height')
  assert.ok(mHtml, 'src/renderer/index.html missing #titlebar height')
  assert.equal(mMain[1], mCss[1], `TITLEBAR_HEIGHT (${mMain[1]}) !== --chrome-row-height (${mCss[1]})`)
  assert.equal(mMain[1], mHtml[1], `TITLEBAR_HEIGHT (${mMain[1]}) !== #titlebar height (${mHtml[1]})`)
})

// 2. 网页体验版不依赖桌面端 electronAPI（docs/web-playground.md）
check('网页体验版 src/web/ 不引用 electronAPI', () => {
  const files = listFiles('src/web', (f) => /\.(ts|tsx|js|mjs|html)$/.test(f))
  assert.ok(files.length > 0, 'src/web/ should contain source files')
  for (const file of files) {
    const text = read(file)
    assert.ok(!/\belectronAPI\b/.test(text), `${file} must not reference electronAPI`)
  }
})

// 2（续）编辑器核心被网页体验版原样复用，那里没有 electronAPI：核心里的调用一律可选链（vite.web.config.ts）
check('编辑器核心 src/renderer/editor/ 对 electronAPI 只做可选调用', () => {
  const files = listFiles('src/renderer/editor', (f) => /\.(ts|tsx)$/.test(f))
  assert.ok(files.length > 0, 'src/renderer/editor/ should contain source files')
  for (const file of files) {
    for (const [index, line] of read(file).split('\n').entries()) {
      const unguarded = /\belectronAPI\.(?!\?)/.test(line) || /\belectronAPI\?\.\w+\(/.test(line)
      assert.ok(!unguarded, `${file}:${index + 1} must call electronAPI as electronAPI?.method?.()`)
    }
  }
})

// 3. 编辑器核心不直接导入带 Emoji 扩展的默认 markdownLanguage（docs/editor-architecture.md）
check('编辑器不直接导入 @codemirror/lang-markdown 的 markdownLanguage', () => {
  const files = listFiles('src/renderer/editor', (f) => f.endsWith('.ts'))
  for (const file of files) {
    const text = read(file)
    const badImport = /import\s*\{[^}]*\bmarkdownLanguage\b[^}]*\}\s*from\s*['"]@codemirror\/lang-markdown['"]/
    assert.ok(!badImport.test(text), `${file} imports markdownLanguage directly (enables Emoji extension and breaks timestamps)`)
  }
})

// 4. 主题派生颜色变量不定义在 :root 上（design.md：:root 会把浅色默认值算死）
check('主题派生颜色变量 (color-mix) 不定义在 :root 上', () => {
  for (const file of ['src/renderer/themes/base.css', 'src/renderer/themes/editor-preview.css']) {
    const css = read(file)
    const rootBlocks = css.matchAll(/(?:^|\n)\s*:root(?:\s*,\s*[^{]+)?\s*\{([^}]*)\}/g)
    for (const m of rootBlocks) {
      assert.ok(
        !/color-mix\s*\(/.test(m[1]),
        `${file} defines a color-mix() variable inside :root; move it to body so themes override it`
      )
    }
  }
})

// 5. 块级 widget 的光标缓冲块不用 display: none（editor-preview.css）
check('块级 widget 的 .cm-widgetBuffer 使用脱离行内流而非 display: none', () => {
  const css = read('src/renderer/themes/editor-preview.css')
  const m = css.match(
    /\.cm-content\s+\.cm-line:has\(>\s*\.cm-md-mermaid\)\s*>\s*\.cm-widgetBuffer[^{]*\{([^}]*)\}/
  )
  assert.ok(m, 'Missing block widget .cm-widgetBuffer rule in editor-preview.css')
  assert.ok(/position:\s*absolute/.test(m[1]), 'Block widget .cm-widgetBuffer must use position: absolute')
  assert.ok(!/display:\s*none/.test(m[1]), 'Block widget .cm-widgetBuffer must not use display: none')
})

// 6. 顶栏克制与图标规范（design.md：顶栏最多 4 个按钮，图标带 aria-label、stroke-width="1.3"、不用原生 title）
check('顶栏按钮数量、线性 SVG 线宽与无原生 title 约束', () => {
  const html = read('src/renderer/index.html')
  const titlebarMatch = html.match(/<div id="titlebar">([\s\S]*?)<\/div>\s*<div id="hover-tip"/)
  assert.ok(titlebarMatch, 'Could not locate #titlebar in src/renderer/index.html')
  const titlebar = titlebarMatch[1]

  const titlebarButtons = [...titlebar.matchAll(/<button\b([^>]*)>/g)]
  assert.ok(
    titlebarButtons.length <= 4,
    `#titlebar has ${titlebarButtons.length} buttons (expected <= 4: app-menu-btn + 3 right-hand controls)`
  )
  for (const m of titlebarButtons) {
    assert.ok(!/\btitle=/.test(m[1]), `#titlebar button must not use native title attribute: <button${m[1]}>`)
    assert.ok(/\baria-label=/.test(m[1]), `#titlebar button must declare aria-label: <button${m[1]}>`)
  }

  const iconButtons = [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)].filter((m) =>
    /<svg\b/.test(m[2])
  )
  assert.ok(iconButtons.length > 0, 'Expected icon buttons in src/renderer/index.html')
  for (const m of iconButtons) {
    assert.ok(/\baria-label=/.test(m[1]), `Icon button missing aria-label: <button${m[1]}>`)
    const svgs = [...m[2].matchAll(/<svg\b([^>]*)>/g)]
    for (const s of svgs) {
      assert.ok(
        /stroke-width="1\.3"/.test(s[1]),
        `Icon SVG must use stroke-width="1.3": <svg${s[1]}>`
      )
    }
  }
})

// 7. 对外文案禁用破折号（PRINCIPLES.md）
check('changelog 与 social 对外文案不使用破折号 (—)', () => {
  const targets = ['resources/demo/changelog.md', ...listFiles('docs/social', (f) => f.endsWith('.md'))]
  for (const file of targets) {
    const text = read(file)
    const idx = text.indexOf('—')
    assert.equal(idx, -1, `${file} contains an em-dash (—) at offset ${idx}`)
  }
})

// 8. package.json 版本与 changelog 顶节一致（release.yml 依赖它生成 Release Notes）
check('package.json 版本号在 resources/demo/changelog.md 中存在对应章节', () => {
  const pkg = JSON.parse(read('package.json'))
  const changelog = read('resources/demo/changelog.md')
  const heading = `## v${pkg.version}`
  assert.ok(
    changelog.includes(heading),
    `resources/demo/changelog.md is missing section "${heading}" matching package.json version`
  )
})

// 9. 打包体积与更新契约（electron-builder.yml / docs/packaging.md）
check('electron-builder.yml 排除 node_modules、裁剪语言包且 NSIS 产物名无空格', () => {
  const yml = read('electron-builder.yml')
  assert.ok(yml.includes("'!node_modules/**/*'"), 'electron-builder.yml must exclude !node_modules/**/*')
  assert.ok(yml.includes('electronLanguages:'), 'electron-builder.yml must restrict electronLanguages')
  const nsisBlock = yml.match(/\bnsis:\s*\n([\s\S]*?)(?:\n\S|$)/)
  assert.ok(nsisBlock, 'electron-builder.yml missing nsis block')
  const artifact = nsisBlock[1].match(/artifactName:\s*(.+)/)
  assert.ok(artifact, 'nsis block missing artifactName')
  assert.ok(!/\s/.test(artifact[1].trim()), `nsis.artifactName must not contain spaces: ${artifact[1]}`)
})

// 10. 验收脚本不冒用无效的 --window-position
check('scripts/verify-*.mjs 不使用对 Electron 无效的 --window-position', () => {
  const scripts = listFiles('scripts', (f) => path.basename(f).startsWith('verify-'))
  for (const file of scripts) {
    const text = read(file)
    assert.ok(!/--window-position\b/.test(text), `${file} uses --window-position (ignored by Electron; use scripts/offscreen-window.cjs)`)
  }
})

// 11. 仓库规则与文档内的相对链接不断链
check('规则与设计文档中的相对链接均指向存在的文件', () => {
  const docFiles = [
    ...['AGENTS.md', 'PRINCIPLES.md', 'design.md'].filter((f) => fs.existsSync(path.join(ROOT, f))),
    ...listFiles('docs', (f) => f.endsWith('.md') && !f.startsWith('docs/social/'))
  ]
  const linkRe = /\[[^\]]+\]\(([^)#]+)(?:#[^)]*)?\)/g
  for (const file of docFiles) {
    const text = read(file)
    const dir = path.dirname(path.join(ROOT, file))
    for (const m of text.matchAll(linkRe)) {
      const target = m[1].trim()
      if (!target || /^(https?:|mailto:|#)/.test(target)) continue
      const resolved = path.resolve(dir, target)
      assert.ok(fs.existsSync(resolved), `${file} has broken relative link: (${target})`)
    }
  }
})

// 12. 首帧主题：启动脚本在 body 最前同步执行，主题清单与 theme-manager 一致，挂的类与 loadSavedTheme 的结论一致
check('首帧主题脚本 theme-boot.js 在 body 最前同步加载，主题清单与 theme-manager 一致', () => {
  const html = read('src/renderer/index.html')
  const firstInBody = html.match(/<body>\s*(?:<!--[\s\S]*?-->\s*)*(<script\b[^>]*>)/)
  assert.ok(firstInBody, 'src/renderer/index.html: the first element in <body> must be the theme-boot script')
  assert.ok(/\bsrc="\/theme-boot\.js"/.test(firstInBody[1]), `first <body> script must load /theme-boot.js: ${firstInBody[1]}`)
  // 匹配属性名，避免 type="module" 的结束引号与 > 之间没有单词边界而漏检。
  const blocksParser = tag => !/\s(?:async|defer|nomodule|type)(?=[\s=/>])/i.test(tag)
  assert.ok(blocksParser(firstInBody[1]), 'theme-boot.js must use a classic script without type, async, defer or nomodule')
  for (const attr of ['type="module"', "type = 'module'", 'TYPE=module', 'defer', 'async', 'nomodule']) {
    assert.ok(!blocksParser('<script src="/theme-boot.js" ' + attr + '>'), 'must reject ' + attr)
  }

  const managerThemes = Object.keys(
    Function(`return ${read('src/renderer/themes/theme-manager.ts').match(/const themes: Record<string, string> = (\{[\s\S]*?\n\})/)[1]}`)()
  )
  const boot = read('src/renderer/public/theme-boot.js')
  const bootThemes = Function(`return ${boot.match(/var themes = (\[[^\]]*\])/)[1]}`)()
  assert.deepEqual([...bootThemes].sort(), [...managerThemes].sort(), 'theme-boot.js theme list must match themes in theme-manager.ts')

  const run = (saved, throws = false) => {
    const classes = new Set()
    const sandbox = {
      localStorage: { getItem: () => { if (throws) throw new Error('blocked'); return saved } },
      document: { body: { classList: { add: (c) => classes.add(c) } } }
    }
    Function('localStorage', 'document', boot)(sandbox.localStorage, sandbox.document)
    return [...classes]
  }
  assert.deepEqual(run('nord'), ['theme-nord'])
  assert.deepEqual(run(null), ['theme-elegant'], 'first launch must start on elegant')
  assert.deepEqual(run('retired-theme'), ['theme-elegant'], 'unknown names must fall back to elegant')
  assert.deepEqual(run('', true), ['theme-elegant'], 'unavailable storage must fall back to elegant')
  assert.deepEqual(run('custom:mine.css'), [], 'a custom theme must wait for its stylesheet')
})

let failed = 0
for (const { name, fn } of checks) {
  try {
    fn()
    console.log(`✓ ${name}`)
  } catch (err) {
    failed++
    console.error(`✗ ${name}\n  ${err instanceof Error ? err.message : String(err)}`)
  }
}

console.log(`\n${checks.length - failed} passed / ${failed} failed`)
if (failed > 0) process.exit(1)
