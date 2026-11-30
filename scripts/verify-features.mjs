#!/usr/bin/env node
// 功能验收：把 changelog 里承诺过的功能，在新编辑器核心下逐条量一遍。
//
// 为什么需要它：换核心（milkdown/ProseMirror → CodeMirror 6 文本优先）会静默丢掉
// 一批「渲染 + 交互」能力——类型检查过得去，构建也过得去，只有真机上才看得出
// 图片不显示、脚注没预览、复制出来是源码。这个脚本把那些能力写成断言。
//
// 用法: npm run verify:features（先 npm run build）
// 只验 Mermaid 点击往返：npm run verify:features -- --mermaid-only
// 只验代码块与正文的光标颜色：npm run verify:features -- --cursor-only
// 只验列表中表格导出：npm run verify:features -- --list-export-only
// 窗口放在屏幕外，不占用屏幕；一次启动跑完所有断言。
//
// 注意：页面侧表达式写在模板字符串里，反斜杠会被模板字符串吃掉一次，
// 所以那边一律用 includes() 而不是正则；非要匹配反引号时写 \x60。
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { assertBuildFresh } from './build-freshness.mjs'
import { stopVerifyApp, verifyWorkdir, waitForDebugPort } from './verify-workdir.mjs'

const APP = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')
assertBuildFresh()
const { dir: WORK, udd } = verifyWorkdir('features')
const launcher = process.env.COLAMD_VERIFY_VISIBLE === '1' ? join(WORK, 'launch.cjs') : 'scripts/offscreen-window.cjs'
if (process.env.COLAMD_VERIFY_VISIBLE === '1') {
  writeFileSync(launcher, `const {app}=require('electron');const {join}=require('path');const {mkdirSync}=require('fs');const profile=process.argv.find(argument=>argument.startsWith('--user-data-dir=')).slice('--user-data-dir='.length);const verificationHome=join(profile,'isolated-home');mkdirSync(verificationHome,{recursive:true});app.setPath('home',verificationHome);app.on('browser-window-created',(_event,window)=>window.webContents.setBackgroundThrottling(false));require(${JSON.stringify(join(APP, 'dist/main/index.js'))})`)
}

/** 1×1 透明 PNG，用来验证本地图片能不能画出来。 */
const PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64'
)

/**
 * 夹具：每一条对应 changelog 里一个承诺。断言按「文字片段」定位行，片段必须唯一。
 */
function fixture() {
  return [
    '---',
    'title: 功能验收',
    'tags: [a, b]',
    '---',
    '',
    '# 一级标题',
    '',
    '普通段落，含 **加粗**、*斜体*、~~删除线~~、`行内代码`、==高亮==、',
    '[链接文字](https://example.com/a) 和 [站内跳转](#一级标题)。',
    '[相对链接](neighbor.html) 和 [普通文字](example-unsupported:sample)。',
    '',
    'NEEL 前半段的锚点。',
    '',
    // 交互用的图放在首屏，鼠标坐标无需依赖放大的虚拟视口。
    '```mermaid',
    'graph TD; A-->B;',
    '```',
    '',
    '**00:00:17 开场**',
    '',
    '![本地图片](pixel.png)',
    '',
    // 链接里只包一张图：链接 mark 和图片 widget 盖同一段区间（#157）
    '[![链接里的图](pixel.png)](https://example.com/img)',
    '',
    '## 二级标题',
    '',
    '- 无序项一',
    '- 无序项二',
    '  - 嵌套项',
    '- [ ] 待办未完成',
    '- [x] 待办已完成',
    '',
    '1. 有序项一',
    '3. 有序项二',
    '4. 有序项三',
    '',
    '> 引用文字',
    '> 引用第二行',
    '',
    '5. 起点为五',
    '6. 起点为六',
    '',
    '---',
    '',
    '```js',
    '// 注释一行',
    '# 这一行在代码块里，不该进大纲',
    'const answer = 42',
    'function greet(name) {',
    "  return 'hi ' + name",
    '}',
    '```',
    '',
    '| 列甲 | 列乙 |',
    '| --- | --- |',
    '| 甲一 | 乙一<br/>乙二 |',
    '| ![格子里的图](pixel.png) | 乙三 |',
    // #161：格子里的单词含下划线时，两个相邻单词之间的那一对 `_` 曾经被当斜体吃掉。
    '| 甲二 | local_upload / external_api / excel_upload |',
    '| *真斜体* | snake_case_name |',
    // #197：格子里的行内公式要画成公式，不能留下字面的美元符号。
    '| 甲三 | Bansal 等的 $\\delta$ 窗口 |',
    '',
    '行内公式 $a^2+b^2=c^2$ 与价格 $349。',
    '',
    '> ```bash',
    '> npm run quoted',
    '> ```',
    '',
    '$$',
    '\\int_0^1 x^2 dx',
    '$$',
    '',
    '脚注引用[^note]。',
    '',
    '[^note]: 脚注定义内容。',
    '',
    '<div class="raw-html">HTML 块</div>',
    '',
    // #125：行内成对标签（<span style="color">…</span>）的 style 生效。开、合两个标签
    // 藏起来，中间的文字套一个 mark 装饰。这条断言钉住「红色的字」真的是红的。
    '行内上色：<span style="color: #ff0000">红色的字</span>。',
    '',
    // 查找跳转的靶子：这一条在文档最末尾，一屏高的视口里绝对看不见。
    'NEEL 后半段的锚点。',
    ''
  ].join('\n')
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    let id = 0
    const pending = new Map()
    ws.addEventListener('open', () => resolve({
      send(method, params = {}) {
        return new Promise((res, rej) => {
          const msgId = ++id
          pending.set(msgId, { res, rej })
          ws.send(JSON.stringify({ id: msgId, method, params }))
        })
      },
      close: () => ws.close()
    }))
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data)
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id)
        pending.delete(msg.id)
        msg.error ? rej(new Error(JSON.stringify(msg.error))) : res(msg.result)
      }
    })
    ws.addEventListener('error', () => reject(new Error(`连接不上 ${url}`)))
    // 窗口被杀掉时 socket 会自己关：这时候必须有动静。以前挂着的请求永远不 settle，
    // 事件循环一空，脚本就静默 exit 0（2026-10-06 为了这个查了半小时）。
    ws.addEventListener('close', () => {
      for (const [, pending_] of pending) pending_.rej(new Error('调试目标已关闭（窗口被杀了？）'))
      pending.clear()
    })
  })
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitTarget(port, predicate, ms = 30000) {
  const started = Date.now()
  while (Date.now() - started < ms) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
      const hit = list.find(predicate)
      if (hit) return hit
    } catch { /* 还没起来 */ }
    await sleep(250)
  }
  throw new Error('等不到调试目标')
}

function evaluate(client, expression) {
  return client.send('Runtime.evaluate', {
    expression, includeCommandLineAPI: true, returnByValue: true, awaitPromise: true
  }).then((result) => {
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails).slice(0, 500))
    return result.result?.value
  })
}

/** 把界面上所有该量的东西一次量完，断言在 Node 侧做。 */
const MEASURE = `(() => {
  const q = (s) => [...document.querySelectorAll(s)]
  const content = document.querySelector('#editor .cm-content')
  const lines = q('#editor .cm-line')
  const lineOf = (frag) => lines.find((l) => l.textContent.includes(frag))
  const text = (el) => (el ? el.textContent : null)
  const has = (el, frag) => (el ? el.textContent.includes(frag) : null)
  const colorOf = (el) => (el ? getComputedStyle(el).color : null)
  // 文字实际落在哪个元素上就量哪个：行元素一直报正文色，真正发灰的是行里被语法
  // 高亮包起来的那层 span（2026-10-25 踩过：只量行元素，断言全绿，列表还是灰的）。
  const textColorOf = (needle) => {
    const line = lineOf(needle)
    if (!line) return '缺'
    const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT)
    let node
    while ((node = walker.nextNode())) {
      if (node.textContent.includes(needle)) return getComputedStyle(node.parentElement).color
    }
    return '没找到'
  }

  return JSON.stringify({
    headings: {
      h1: q('.cm-md-atxheading1').length,
      h2: q('.cm-md-atxheading2').length,
      raw: has(lineOf('一级标题'), '#')
    },
    inline: {
      strong: q('.cm-md-strong').length,
      em: q('.cm-md-em').length,
      strike: q('.cm-md-strike').length,
      // 加粗只用字重、删除线只用划线，都不换颜色（2026-10-25 定：文字颜色要少）
      strongColor: (() => { const el = q('.cm-md-strong')[0]; return el ? getComputedStyle(el).color : null })(),
      strikeColor: (() => { const el = q('.cm-md-strike')[0]; return el ? getComputedStyle(el).color : null })(),
      code: q('.cm-md-inlinecode').length,
      highlight: q('.cm-md-highlight').length,
      raw: has(lineOf('普通段落'), '**') || has(lineOf('普通段落'), '==') || has(lineOf('普通段落'), '~~')
    },
    // 时间戳：一行粗体的 00:00:17 开场，必须整行同一个颜色。曾经中间那段被当成
    // emoji 短代码（character 是 string 的子标签），被代码块的字符串色染绿。
    timestamp: {
      colors: [...new Set([...lineOf('00:00:17').querySelectorAll('span')]
        .filter((el) => el.children.length === 0 && el.textContent.trim())
        .map((el) => getComputedStyle(el).color))],
      spans: [...lineOf('00:00:17').querySelectorAll('span')].filter((el) => el.textContent.trim()).map((el) => el.textContent)
    },
    link: {
      anchors: q('#editor [data-href]').length,
      brackets: has(lineOf('链接文字'), ']('),
      url: text(lineOf('链接文字'))
    },
    image: {
      imgs: q('#editor img').filter((i) => !i.classList.contains('cm-widgetBuffer')).length,
      src: (q('#editor img').filter((i) => !i.classList.contains('cm-widgetBuffer'))[0] || { getAttribute: () => null }).getAttribute('src'),
      naturalWidth: (q('#editor img').filter((i) => !i.classList.contains('cm-widgetBuffer'))[0] || {}).naturalWidth || 0,
      raw: has(lineOf('pixel.png'), '![')
    },
    list: {
      bullets: q('.cm-md-li-bullet').length,
      // 嵌套那一行的层级类：必须只有它自己那一层。
      // 一个 ListItem 的区间包含它的子列表，按区间铺类的话这里会同时出现 li-0 和 li-1。
      nestedClass: (() => {
        const line = lines.find((l) => l.textContent.includes('嵌套项'))
        return line ? line.className : null
      })(),
      nested: q('.cm-md-li-1').length,
      tasks: q('.cm-md-task').length,
      checked: q('.cm-md-task-checked').length,
      ordered: text(lineOf('有序项一')),
      // 列表的文字、圆点、序号都必须是正文色。
      // 量的是**文字所在的那个元素**，不是行元素：行元素一直报正文色，真正发灰的是
      // 行里被语法高亮包起来的那层 span（2026-10-25 踩过：只量行元素，断言全绿，
      // 屏幕上整段列表还是灰的）。
      bodyColor: getComputedStyle(q('#editor .cm-content')[0]).color,
      ulTextColor: textColorOf('无序项一'),
      olTextColor: textColorOf('有序项一'),
      bulletColor: (() => { const b = q('.cm-md-li-bullet')[0]; return b ? getComputedStyle(b).color : null })(),
      markColor: (() => {
        // 量序号那个**字**的颜色，不是外层的颜色：True 灰的是嵌在 cm-md-listmark
        // 里面的高亮 span，外面那层一直是正文色（2026-10-25 又踩了一次）。
        const line = lines.find((l) => l.textContent.includes('有序项一'))
        if (!line) return null
        const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT)
        let node
        while ((node = walker.nextNode())) {
          const raw = node.textContent.trim()
          const digits = raw.slice(0, -1)
          if (raw.endsWith('.') && digits.length > 0 && [...digits].every((c) => c >= '0' && c <= '9')) {
            return getComputedStyle(node.parentElement).color
          }
        }
        return null
      })()
    },
    table: {
      tables: q('.cm-md-table-widget').length,
      cells: q('.cm-md-table-row:not(.cm-md-table-header) .cm-md-table-cell').length,
      headers: q('.cm-md-table-header .cm-md-table-cell').length,
      // 格子里的 <br/> 要画成换行，格子里的图片要画出来
      brs: q('.cm-md-table-cell br').length,
      imgs: q('.cm-md-table-cell img').length,
      // #161：只有真正的星号斜体该成斜体，词中下划线不能
      ems: q('.cm-md-table-cell .cm-md-em').map((e) => e.textContent),
      // #197：格子里的行内公式要画成公式，不能留下字面的美元符号
      math: q('.cm-md-table-row:not(.cm-md-table-header) .cm-md-table-cell .katex').length,
      mathErrors: q('.cm-md-table-row:not(.cm-md-table-header) .cm-md-table-cell .cm-md-math-error').length,
      cellTexts: q('.cm-md-table-row:not(.cm-md-table-header) .cm-md-table-cell').map((td) => td.textContent)
    },
    quote: {
      count: q('.cm-md-blockquote').length,
      raw: (text(lineOf('引用文字')) || '').startsWith('>'),
      // 引用只用竖线和底色区分，文字仍是正文色：文字颜色越少越干净（2026-10-25 定）
      textColor: textColorOf('引用文字')
    },
    hr: { count: q('.cm-md-hr').length },
    // #199：块级 widget 的上下外边距不能占位。CodeMirror 量块高时用的是
    // getBoundingClientRect()，外边距不在 rect 里，但浏览器排版时又真占着，
    // 于是 widget 下面每一行的实际位置都比 CodeMirror 记的偏低，点正文就落到下一行。
    layout: (() => {
      const view = document.querySelector('#editor .cm-content').cmTile.root.view
      const content = view.contentDOM
      const base = content.getBoundingClientRect().top + parseFloat(getComputedStyle(content).paddingTop) - view.scrollDOM.scrollTop
      const rows = [...content.querySelectorAll('.cm-md-table-widget, .cm-md-mermaid, .cm-md-math-block, .cm-md-html-block')].map((el) => {
        const isTableWrapper = el.classList.contains('cm-md-table-widget')
        const lineEl = isTableWrapper ? el.querySelector('.cm-line') : el.closest('.cm-line')
        const from = isTableWrapper && lineEl ? view.posAtDOM(lineEl) : Number(el.dataset.sourceFrom)
        const style = getComputedStyle(el)
        // 量它所在的那一行：屏幕上这一行在哪、多高，跟 CodeMirror 记的必须一样
        const line = lineEl ? lineEl.getBoundingClientRect() : el.getBoundingClientRect()
        // 段落排版会在块前插入留白 widget，lineBlockAt 返回「留白＋正文」复合块，
        // 位置要和正文那一段比，不能拿复合块顶边当正文顶边。
        const outer = Number.isFinite(from) ? view.lineBlockAt(from) : null
        const block = outer && Array.isArray(outer.type)
          ? outer.type.find((part) => part.type === 0 && part.from <= from && part.to >= from) ?? outer
          : outer
        const round = (v) => Math.round(v * 10) / 10
        return {
          cls: el.className.split(' ')[0],
          gap: block ? round(line.top - base - block.top) : null,
          heightGap: block ? round(line.height - block.height) : null,
          margin: style.marginTop + '/' + style.marginBottom,
        }
      })
      return {
        count: rows.length,
        worst: rows.reduce((max, r) => Math.max(max, Math.abs(r.gap ?? 0), Math.abs(r.heightGap ?? 0)), 0),
        rows,
      }
    })(),
    math: { katex: q('.katex').length, block: q('.cm-md-math-block').length, error: q('.cm-md-math-error').length },
    mermaid: { ready: q('.cm-md-mermaid-ready').length, svg: q('.cm-md-mermaid svg').length, failed: q('.cm-md-mermaid-failed').length },
    code: (() => {
      const block = q('.cm-md-codeblock')
      const tokens = block
        .flatMap((l) => [...l.querySelectorAll('span')])
        .filter((s) => s.textContent.trim() !== '' && s.className !== '')
        .map((s) => ({ text: s.textContent, color: getComputedStyle(s).color }))
      const colors = []
      for (const t of tokens) if (colors.indexOf(t.color) === -1) colors.push(t.color)
      return {
        lines: block.length,
        fenceVisible: content ? content.textContent.indexOf('\\x60\\x60\\x60') !== -1 : null,
        tokens: tokens.length,
        colors: colors.length,
        sample: tokens.slice(0, 6).map((t) => t.text + ' ' + t.color).join(' | '),
        bodyColor: colorOf(content),
        copyButton: q('.code-copy-btn').length,
        langLabel: q('.cm-md-codeinfo').length,
        // #154：代码块的底色必须画在选区层下面。底色若压在上面，代码块里选中
        // 看不到高亮，只有代码块两侧多出一条色带。
        lineBg: (block[1] || block[0]) ? getComputedStyle(block[1] || block[0]).backgroundColor : null,
        underBg: (block[1] || block[0]) ? getComputedStyle(block[1] || block[0], '::after').backgroundColor : null,
        underZ: (block[1] || block[0]) ? getComputedStyle(block[1] || block[0], '::after').zIndex : null,
        selLayerZ: document.querySelector('.cm-selectionLayer')
          ? getComputedStyle(document.querySelector('.cm-selectionLayer')).zIndex
          : null
      }
    })(),
    frontmatter: {
      count: q('.cm-md-frontmatter').length,
      // 阅读时不应占位置：行元素还在，但不该有高度
      visible: q('.cm-md-frontmatter').filter((el) => el.getBoundingClientRect().height > 0).length,
      color: colorOf(q('.cm-md-frontmatter')[0]),
      bodyColor: colorOf(document.querySelector('#editor .cm-content'))
    },
    footnote: {
      refs: q('.cm-md-footnote-ref').length,
      previewCard: q('.footnote-preview').length,
      raw: has(lineOf('脚注引用'), '[^')
    },
    html: { rendered: q('#editor .raw-html').length, raw: has(lineOf('HTML 块'), '<div') },
    inlineColor: (() => {
      const el = [...document.querySelectorAll('#editor .cm-content *')]
        .find((n) => n.textContent.trim() === '红色的字')
      return el ? colorOf(el) : null
    })(),
    exportHtml: (() => {
      const out = typeof window.__colamdExportDocumentHTML === 'function'
        ? window.__colamdExportDocumentHTML()
        : ''
      return {
        size: out.length,
        listGeometry: (() => {
          const article = document.createElement('article')
          article.className = 'colamd-document'
          article.innerHTML = '<ul><li>甲<ul><li>乙<ul><li>丙</li></ul></li></ul></li></ul>'
          document.body.appendChild(article)
          const left = article.firstChild.getBoundingClientRect().left
          const positions = [...article.querySelectorAll('li')].map(li => {
            const range = document.createRange()
            range.selectNodeContents(li.firstChild)
            return [li.getBoundingClientRect().left - left, range.getBoundingClientRect().left - left]
          })
          article.remove()
          return positions
        })(),
        codeColor: (() => {
          const article = document.createElement('article')
          article.className = 'colamd-document'
          article.innerHTML = '<pre><code>const answer = 42</code></pre>'
          document.body.appendChild(article)
          const exported = getComputedStyle(article.querySelector('code')).color
          const editor = getComputedStyle(document.querySelector('.cm-md-codeblock')).color
          article.remove()
          return { exported, editor }
        })(),
        strong: /<strong>/i.test(out),
        em: /<em>/i.test(out),
        img: /<img[^>]+src/i.test(out),
        mermaid: q('.cm-md-mermaid-ready svg').some((svg) => out.includes(svg.outerHTML)),
        anchor: /<a[^>]+href/i.test(out),
        safeLinks: out.includes('href="https://example.com/a"') && out.includes('href="#一级标题"') &&
          out.includes('href="neighbor.html"') && out.includes('普通文字') && !out.includes('example-unsupported:'),
        list: /<ul>|<ol>/i.test(out),
        code: /<pre><code>/i.test(out),
        // 这段代码住在模板字符串里，反引号和反斜杠都得再转一层（下面 rgba 那条同理）
        codeFenceFree: !/<pre><code>[\\s\\S]*?\`\`\`[\\s\\S]*?<\\/code><\\/pre>/i.test(out),
        table: /<table/i.test(out),
        quote: /<blockquote>/i.test(out),
        heading: /<h1>/i.test(out),
        cmLine: /class="cm-line/.test(out),
        cmClass: /cm-md-/.test(out),
        cmClassNames: (out.match(/cm-md-[a-z0-9-]+/g) || []).filter((v, i, a) => a.indexOf(v) === i).join(','),
        frontmatter: /title: 功能验收/.test(out)
      }
    })()
  })
})()`

/**
 * 复制一段带加粗的选区，看剪贴板里两个口味各是什么。
 *
 * 选区走键盘（点一下定位光标，Home、Shift+End），不自己设 DOM 选区：
 * CodeMirror 会重渲染行元素，程序设的 DOM 选区可能被丢掉或映射错位置，实测时好时坏。
 */
/**
 * 查找跳转的现场量法。视口被压成一屏高，所以「当前匹配项在视野里」这件事
 * 必须靠 getBoundingClientRect 判，不能像以前那样数 DOM 里的高亮元素个数：
 * 远处的匹配项本来就不在 DOM 里，数不出来。
 */
const SEARCH_JUMP = `JSON.stringify((() => {
  const sc = document.querySelector('#editor .cm-scroller')
  const cur = document.querySelector('#editor .search-match-current')
  const rect = cur ? cur.getBoundingClientRect() : null
  return {
    count: document.querySelector('.search-count') ? document.querySelector('.search-count').textContent : null,
    scrollTop: sc ? Math.round(sc.scrollTop) : null,
    currentInDom: !!cur,
    currentVisible: !!(rect && rect.top >= 0 && rect.bottom <= window.innerHeight),
    rect: rect ? { top: Math.round(rect.top), bottom: Math.round(rect.bottom) } : null
  }
})())`

/**
 * 选中文字看得清吗。
 *
 * 只读变量值不够：CodeMirror 的 baseTheme 给选区钉的规则优先级更高，我们写的
 * `var(--selection-bg)` 可能压根没生效，而它默认是一条不透明的浅紫 #d7d4f0。
 * 所以这里量的是实际观感：把半透明的色带合成到底色上，再和文字色比对比度。
 * 量完把主题类原样换回去，不影响后面的断言。
 */
const SELECTION_READABILITY = `JSON.stringify((() => {
  const saved = document.body.className
  ;[...document.body.classList].filter((c) => c.startsWith('theme-')).forEach((c) => document.body.classList.remove(c))
  document.body.classList.add('theme-dark')

  const parse = (value) => {
    const m = /rgba?\\(\\s*([\\d.]+)[,\\s]+([\\d.]+)[,\\s]+([\\d.]+)(?:[,/]\\s*([\\d.]+))?\\s*\\)/.exec(value || '')
    return m ? { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] } : null
  }
  const hex = (value) => {
    const m = /^#([0-9a-f]{6})$/i.exec((value || '').trim())
    if (!m) return parse(value)
    const n = parseInt(m[1], 16)
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, a: 1 }
  }
  const lum = (c) => {
    const f = (u) => { u /= 255; return u <= 0.03928 ? u / 12.92 : Math.pow((u + 0.055) / 1.055, 2.4) }
    return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b)
  }
  const ratio = (a, b) => {
    const la = lum(a), lb = lum(b)
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
  }

  const band = document.querySelector('#editor .cm-selectionLayer .cm-selectionBackground')
  const line = [...document.querySelectorAll('#editor .cm-line')].find((l) => l.textContent.includes('待办未完成'))
  const page = hex(getComputedStyle(document.body).getPropertyValue('--bg-color'))
  const bandColor = band ? parse(getComputedStyle(band).backgroundColor) : null
  const textColor = parse(line ? getComputedStyle(line).color : '')
  let effective = null, contrast = null
  if (bandColor && page && textColor) {
    effective = {
      r: Math.round(bandColor.r * bandColor.a + page.r * (1 - bandColor.a)),
      g: Math.round(bandColor.g * bandColor.a + page.g * (1 - bandColor.a)),
      b: Math.round(bandColor.b * bandColor.a + page.b * (1 - bandColor.a)),
      a: 1
    }
    contrast = Math.round(ratio(textColor, effective) * 100) / 100
  }
  const result = {
    themeClass: document.body.className,
    band: band ? getComputedStyle(band).backgroundColor : null,
    variable: getComputedStyle(document.body).getPropertyValue('--selection-bg').trim(),
    page: page ? 'rgb(' + page.r + ', ' + page.g + ', ' + page.b + ')' : null,
    effective: effective ? 'rgb(' + effective.r + ', ' + effective.g + ', ' + effective.b + ')' : null,
    text: line ? getComputedStyle(line).color : null,
    contrast
  }
  document.body.className = saved
  return result
})())`

const COPY_PROBE = `(() => {
  const selection = window.getSelection()
  const data = new DataTransfer()
  const event = new ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true })
  document.querySelector('#editor .cm-content').dispatchEvent(event)
  return JSON.stringify({
    html: data.getData('text/html'),
    text: data.getData('text/plain'),
    handled: event.defaultPrevented,
    diag: {
      collapsed: selection.isCollapsed,
      ranges: selection.rangeCount,
      children: selection.rangeCount > 0 ? selection.getRangeAt(0).cloneContents().childNodes.length : -1,
      contentFocus: document.querySelector('#editor .cm-content') === document.activeElement
    }
  })
})()`

/**
 * 全选：走 CodeMirror 自己的 keymap。它的 keymap 是 contentDOM 上的 DOM 监听器，
 * 所以合成的 keydown 能进得去（CDP 的真键盘事件反而进不去，实测选不中任何东西）。
 */
const SELECT_ALL = `(() => {
  const content = document.querySelector('#editor .cm-content')
  content.focus()
  content.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'a', code: 'KeyA', metaKey: true, bubbles: true, cancelable: true,
  }))
  return 'ok'
})()`

/**
 * 语法速查那份文档（帮助菜单里那份）的体检。
 *
 * 它是发给用户的**功能演示文档**，也是我们自己看渲染结果最省事的一份：图片、链接、
 * 脚注、公式、HTML、图表、代码着色全在里面。它要是哪一节没渲染，用户一眼就能看到。
 */
const CHEATSHEET_MEASURE = `(() => {
  const q = (s) => [...document.querySelectorAll(s)]
  const imgs = q('#editor img').filter((i) => !i.classList.contains('cm-widgetBuffer'))
  const tokens = q('.cm-md-codeblock span').filter((s) => s.textContent.trim() !== '' && s.className !== '')
  const colors = []
  for (const t of tokens) {
    const c = getComputedStyle(t).color
    if (colors.indexOf(c) === -1) colors.push(c)
  }
  return JSON.stringify({
    lines: q('#editor .cm-line').length,
    fullyRendered: (() => {
      const content = document.querySelector('#editor .cm-content')
      const view = content?.cmTile?.root?.view
      const last = content?.lastChild
      return !!(view && last && !q('#editor .cm-gap').length
        && view.posAtDOM(last, last.childNodes.length) === view.state.doc.length)
    })(),
    images: imgs.length,
    imageLoaded: imgs.length > 0 && imgs[0].naturalWidth > 0,
    imageSrc: imgs.length > 0 ? imgs[0].getAttribute('src') : null,
    katex: q('.cm-md-math .katex').length,
    footnotes: q('.cm-md-footnote-ref').length,
    htmlBlocks: q('.cm-md-html').length,
    mermaid: q('.cm-md-mermaid-ready svg').length,
    codeColors: colors.length,
    headings: q('.cm-md-atxheading1, .cm-md-atxheading2').length,
    codeLines: q('.cm-md-codeblock').length
  })
})()`

/** 一次光标移动要多久：装饰层在选区变化时会重算，长文档上会露馅。 */
const PERF_PROBE = `(async () => {
  const send = (key) => new Promise((resolve) => {
    const event = new KeyboardEvent('keydown', { key: key, code: key, bubbles: true })
    document.querySelector('#editor .cm-content').dispatchEvent(event)
    requestAnimationFrame(() => resolve())
  })
  const started = performance.now()
  for (let i = 0; i < 30; i++) await send('ArrowDown')
  return Math.round(performance.now() - started)
})()`

/** 真键盘连按 30 次下键，量墙钟时间（合成事件 CM6 会忽略，量不到东西）。 */
async function measureKeys(renderer) {
  const started = Date.now()
  for (let i = 0; i < 30; i++) {
    await renderer.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 })
    await renderer.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 })
  }
  return Date.now() - started
}

const checks = []
function check(name, ok, detail) {
  checks.push({ name, ok, detail })
}

function reportChecks() {
  const failed = checks.filter((c) => !c.ok)
  for (const c of checks) {
    console.log(`${c.ok ? '✓' : '✗'} ${c.name}${c.ok ? '' : `  ← ${c.detail}`}`)
  }
  console.log(failed.length
    ? `\n✗ ${failed.length}/${checks.length} 条没通过`
    : `\n✓ ${checks.length} 条全通过`)
  if (failed.length) process.exitCode = 1
}

/** 复用当前窗口逐主题截图取色，检查选区是否真的画在引用和代码背景之上。 */
async function checkSelectionVisibility(renderer) {
  const doc = [
    '> 引用文字 ABCDEFGHIJKLMNOPQRSTUVWXYZ 0123456789',
    '> 引用第二行 ABCDEFGHIJKLMNOPQRSTUVWXYZ 0123456789', '',
    '> ```text', '> quoted_code ABCDEFGHIJKLMNOPQRSTUVWXYZ 0123456789',
    '> second_code ABCDEFGHIJKLMNOPQRSTUVWXYZ 0123456789', '> ```', '',
    '> > 嵌套引用 ABCDEFGHIJKLMNOPQRSTUVWXYZ 0123456789', '',
    '```text', 'plain_code ABCDEFGHIJKLMNOPQRSTUVWXYZ 0123456789', '```', '',
    '> 自动换行引用文字 ' + 'ABCDEFGHIJKLMN '.repeat(12), '', '末尾正文',
  ].join('\n')
  const scenarios = [
    ['引用文字', '引用文字', '0123456789'],
    ['引用多行', '引用文字', '引用第二行 ABCDEFGHIJKLMNOPQRSTUVWXYZ 0123456789'],
    ['引用内代码', 'quoted_code', 'second_code ABCDEFGHIJKLMNOPQRSTUVWXYZ 0123456789'],
    ['跨引用与代码', '引用文字', 'second_code ABCDEFGHIJKLMNOPQRSTUVWXYZ 0123456789'],
    ['嵌套引用', '嵌套引用', '0123456789'],
    ['普通代码', 'plain_code', '0123456789'],
    ['自动换行引用', '自动换行引用文字', 'ABCDEFGHIJKLMN '.repeat(12).trim()],
    ['鼠标拖选引用', '引用文字', '0123456789', 'mouse'],
    ['失焦引用内代码', 'quoted_code', 'second_code ABCDEFGHIJKLMNOPQRSTUVWXYZ 0123456789', 'blur'],
  ]
  const themes = [
    ...['light', 'dark', 'elegant', 'sepia', 'notion', 'bear', 'writer', 'solarized-dark', 'nord', 'gruvbox', 'dracula', 'midnight']
      .map(name => ({ name, className: `theme-${name}` })),
    ...readdirSync(join(APP, 'themes')).filter(name => name.endsWith('.css')).sort()
      .map(name => ({ name, className: 'theme-custom', css: readFileSync(join(APP, 'themes', name), 'utf8') })),
  ]
  const pixels = async (bands) => {
    const { data } = await renderer.send('Page.captureScreenshot', { format: 'png' })
    return evaluate(renderer, `(async () => {
      const image = new Image(); image.src = 'data:image/png;base64,${data}'; await image.decode()
      const canvas = new OffscreenCanvas(image.width, image.height), ctx = canvas.getContext('2d')
      ctx.drawImage(image, 0, 0)
      const sx = image.width / innerWidth, sy = image.height / innerHeight
      return ${JSON.stringify(bands)}.map(r => {
        const x = Math.ceil((r.x + 2) * sx), end = Math.floor((r.x + r.width - 2) * sx)
        return [...ctx.getImageData(x, Math.ceil((r.y + 2) * sy), end - x, 1).data]
      })
    })()`)
  }
  const saved = await evaluate(renderer, `(() => {
    window.__selectionView = document.querySelector('.cm-content').cmTile.root.view
    window.__selectionState = __selectionView.state
    return {className:document.body.className,width:innerWidth,height:innerHeight,scroll:__selectionView.scrollDOM.scrollTop}
  })()`)
  try {
    await renderer.send('Emulation.setFocusEmulationEnabled', { enabled: true })
    await renderer.send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 1200, deviceScaleFactor: 1, mobile: false })
    await evaluate(renderer, `__selectionView.setState(__selectionState.constructor.create({doc:${JSON.stringify(doc)},extensions:__selectionState.config.base}))`)
    for (const theme of themes) {
      await evaluate(renderer, `(() => {
        document.getElementById('selection-theme')?.remove(); document.body.className = ${JSON.stringify(theme.className)}
        const style = document.createElement('style'); style.id = 'selection-theme'; style.textContent = ${JSON.stringify(theme.css || '')}; document.head.append(style)
        __selectionView.dispatch({selection:{anchor:0}}); __selectionView.focus(); __selectionView.scrollDOM.scrollTop = 0
      })()`)
      await sleep(60)
      for (const [name, start, end, mode] of scenarios) {
        const from = doc.indexOf(start), to = doc.indexOf(end, from) + end.length
        await evaluate(renderer, `__selectionView.dispatch({selection:{anchor:${mode === 'mouse' ? 0 : from},head:${mode === 'mouse' ? 0 : to}}}); __selectionView.focus()`)
        if (mode === 'mouse') {
          const [a, b] = await evaluate(renderer, `[__selectionView.coordsAtPos(${from}),__selectionView.coordsAtPos(${to})].map(r=>({x:r.left,y:(r.top+r.bottom)/2}))`)
          for (const [type, point] of [['mousePressed', a], ['mouseMoved', b], ['mouseReleased', b]]) {
            await renderer.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 })
          }
        }
        if (mode === 'blur') await evaluate(renderer, '__selectionView.contentDOM.blur()')
        await sleep(40)
        const selectedRange = await evaluate(renderer, '[__selectionView.state.selection.main.from,__selectionView.state.selection.main.to]')
        const bands = await evaluate(renderer, `[...document.querySelectorAll('.cm-selectionBackground')].map(el=>{
          const r=el.getBoundingClientRect(); return {x:r.x,y:r.y,width:r.width,height:r.height}
        }).filter(r=>r.width>4 && r.height>4)`)
        const selected = await pixels(bands)
        await evaluate(renderer, '__selectionView.dispatch({selection:{anchor:0}})')
        await sleep(30)
        const collapsed = await pixels(bands)
        const deltas = selected.map((row, band) => {
          let total = 0
          for (let i = 0; i < row.length; i += 4) total += Math.max(...[0, 1, 2].map(c => Math.abs(row[i + c] - collapsed[band][i + c])))
          return Math.round(total / (row.length / 4) * 10) / 10
        })
        check(`${theme.name} ${name}选区可见`, selectedRange[0] === from && selectedRange[1] === to && deltas.length > 0 && deltas.every(delta => delta >= 8),
          `选区=${selectedRange} 选中前后像素差=${deltas}`)
      }
    }
    check('逐主题选区验收不修改文档', await evaluate(renderer, '__selectionView.state.doc.toString()') === doc)
  } finally {
    await evaluate(renderer, `document.getElementById('selection-theme')?.remove(); document.body.className=${JSON.stringify(saved.className)};
      __selectionView.setState(__selectionState); __selectionView.scrollDOM.scrollTop=${saved.scroll}; delete window.__selectionState; delete window.__selectionView`)
    await renderer.send('Emulation.setDeviceMetricsOverride', { width: saved.width, height: saved.height, deviceScaleFactor: 1, mobile: false })
  }
}

/** 点一下某一行（把光标放进去），返回它的坐标。 */
async function clickLine(renderer, fragment) {
  const box = JSON.parse(await evaluate(renderer, `(() => {
    const line = [...document.querySelectorAll('#editor .cm-line')].find((l) => l.textContent.includes(${JSON.stringify(fragment)}))
    if (!line) return JSON.stringify({ x: 0, y: 0 })
    const r = line.getBoundingClientRect()
    return JSON.stringify({ x: Math.round(r.left + 40), y: Math.round(r.top + r.height / 2) })
  })()`))
  for (const type of ['mousePressed', 'mouseReleased']) {
    if (!box.x) break
    await renderer.send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 })
  }
  await sleep(200)
  return box
}

async function lineText(renderer, fragment) {
  return await evaluate(renderer, `(() => {
    const line = [...document.querySelectorAll('#editor .cm-line')].find((l) => l.textContent.includes(${JSON.stringify(fragment)}))
    return line ? line.textContent : null
  })()`)
}

/**
 * 文档里的那一行原文（含行首缩进）。
 *
 * 2026-11-07 起，列表行行首那几个空格在渲染模式下被藏起来了（缩进交给 CSS，不然
 * 「CSS 缩进 + 源码空格」两份叠在一起，越深越夸张），所以量缩进不能再读 DOM 文字。
 */
async function docLine(renderer, fragment) {
  const all = await evaluate(renderer, `document.querySelector('.cm-content').cmTile.root.view.state.doc.toString()`)
  return String(all).split('\n').find((line) => line.includes(fragment)) ?? null
}

async function lineClass(renderer, fragment) {
  return await evaluate(renderer, `(() => {
    const line = [...document.querySelectorAll('#editor .cm-line')].find((l) => l.textContent.includes(${JSON.stringify(fragment)}))
    return line ? line.className : null
  })()`)
}

/** 真键盘按一个键（合成事件 CodeMirror 不认）。 */
async function pressKey(renderer, key, code, keyCode, modifiers = 0) {
  for (const type of ['rawKeyDown', 'keyUp']) {
    await renderer.send('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode: keyCode, modifiers })
  }
  await sleep(200)
}

async function checkSourceShortcut(renderer) {
  await renderer.send('Emulation.setFocusEmulationEnabled', { enabled: true })
  await evaluate(renderer, `document.querySelector('#editor .cm-content').focus()`)
  await pressKey(renderer, '/', 'Slash', 191, 4)
  const source = await evaluate(renderer, `(() => {
    const el = document.getElementById('source-editor')
    return { visible: el.classList.contains('visible'), focused: document.activeElement === el, text: el.value }
  })()`)
  check('源码快捷键切换并聚焦源码', source.visible && source.focused, JSON.stringify(source))
  check('源码快捷键不插入注释', source.text === fixture(), `长度=${source.text.length}`)
  await renderer.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', modifiers: 4, commands: ['selectAll'] })
  const allSource = await evaluate(renderer, `(() => {
    const el = document.getElementById('source-editor')
    return el.selectionStart === 0 && el.selectionEnd === el.value.length && document.activeElement === el
  })()`)
  check('切换源码后全选只选编辑区', allSource, String(allSource))
  await pressKey(renderer, '/', 'Slash', 191, 4)
  const visual = await evaluate(renderer, `document.activeElement === document.querySelector('#editor .cm-content')`)
  check('切回渲染后聚焦编辑区', visual, String(visual))
  await evaluate(renderer, SELECT_ALL)
  const copied = JSON.parse(await evaluate(renderer, COPY_PROBE))
  check('切换往返后全选复制原文', copied.text === fixture(), `长度=${copied.text.length}`)
  await evaluate(renderer, `document.querySelector('#editor .cm-content').dispatchEvent(new KeyboardEvent('keydown', {
    key: '/', code: 'Slash', ctrlKey: true, bubbles: true, cancelable: true
  }))`)
  const ctrlSource = await evaluate(renderer, `document.getElementById('source-editor').classList.contains('visible')`)
  check('Ctrl 源码快捷键接入切换', ctrlSource, String(ctrlSource))
  if (ctrlSource) await pressKey(renderer, '/', 'Slash', 191, 4)
  // 光标跟着切换走：两边是同一份字节，偏移应当一一对应，而不是落到文末或文首
  const into = await evaluate(renderer, `(() => {
    const view = document.querySelector('.cm-content').cmTile.root.view
    const from = view.state.doc.toString().indexOf('二级标题')
    view.dispatch({ selection: { anchor: from, head: from + 2 } })
    view.focus()
    return from
  })()`)
  await pressKey(renderer, '/', 'Slash', 191, 4)
  const sourceCaret = await evaluate(renderer, `(() => {
    const el = document.getElementById('source-editor')
    return [el.selectionStart, el.selectionEnd]
  })()`)
  check('切到源码时保留光标位置', sourceCaret[0] === into && sourceCaret[1] === into + 2, JSON.stringify({ into, sourceCaret }))
  const back = await evaluate(renderer, `(() => {
    const el = document.getElementById('source-editor')
    const at = el.value.indexOf('普通段落')
    el.setSelectionRange(at, at)
    return at
  })()`)
  await pressKey(renderer, '/', 'Slash', 191, 4)
  const visualCaret = await evaluate(renderer, `(() => {
    const main = document.querySelector('.cm-content').cmTile.root.view.state.selection.main
    return [main.anchor, main.head]
  })()`)
  check('切回渲染时保留源码里的光标位置', visualCaret[0] === back && visualCaret[1] === back, JSON.stringify({ back, visualCaret }))
}

/** 图表退出源码后必须原地恢复，不能靠滚动重建视口才出现。 */
async function checkMermaidRestoration(renderer) {
  await renderer.send('Emulation.setFocusEmulationEnabled', { enabled: true })
  const waitForDiagram = async () => {
    for (let i = 0; i < 40; i++) {
      if (await evaluate(renderer, `Array.from(document.querySelectorAll('.cm-md-mermaid-ready svg')).some((svg) => {
        const r = svg.getBoundingClientRect()
        return r.width > 0 && r.height > 0
      })`)) return true
      await sleep(125)
    }
    return false
  }
  const appeared = await waitForDiagram()
  check('Mermaid 点击前已渲染', appeared, `图表出现=${appeared}`)
  if (!appeared) return

  const clickDiagram = async () => {
    const box = JSON.parse(await evaluate(renderer, `(() => {
      const r = document.querySelector('.cm-md-mermaid').getBoundingClientRect()
      return JSON.stringify({ x: Math.round(r.left + 12), y: Math.round(r.top + r.height / 2) })
    })()`))
    for (const type of ['mousePressed', 'mouseReleased']) {
      await renderer.send('Input.dispatchMouseEvent', { type, ...box, button: 'left', clickCount: 1 })
    }
    // 源码展开后等 CM6 完成布局测量，再按行坐标点击，免得落在旧的图表位置上。
    await sleep(200)
  }
  for (let round = 1; round <= 3; round++) {
    await clickDiagram()
    const revealed = await lineText(renderer, 'graph TD; A-->B;')
    check(`Mermaid 第 ${round} 次点击进入源码`, revealed === 'graph TD; A-->B;', `源码=${JSON.stringify(revealed)}`)

    // 只点击块外，期间不滚动、不切模式、不重载文档。
    await clickLine(renderer, '普通段落')
    const restored = await waitForDiagram()
    check(`Mermaid 第 ${round} 次点走后无需滚动恢复`, restored, `图表恢复=${restored}`)
    if (!restored) return
  }

  // 真正改节点，再进入源码撤销：既要能编辑，也要画出最新内容。
  await clickDiagram()
  await clickLine(renderer, 'graph TD; A-->B;')
  await pressKey(renderer, 'End', 'End', 35)
  await pressKey(renderer, 'ArrowLeft', 'ArrowLeft', 37)
  await pressKey(renderer, 'ArrowLeft', 'ArrowLeft', 37, 8)
  await renderer.send('Input.insertText', { text: 'C' })
  const edited = await lineText(renderer, 'graph TD;')
  await clickLine(renderer, '普通段落')
  const editedReady = await waitForDiagram()
  const hasLabel = async (label) => await evaluate(renderer,
    `Array.from(document.querySelectorAll('.cm-md-mermaid svg text')).some((el) => el.textContent.trim() === ${JSON.stringify(label)})`)
  check('Mermaid 编辑节点后渲染最新内容', edited === 'graph TD; A-->C;' && editedReady && await hasLabel('C'),
    `源码=${JSON.stringify(edited)} 图表恢复=${editedReady}`)
  if (!editedReady) return
  await clickDiagram()
  await pressKey(renderer, 'z', 'KeyZ', 90, 4)
  await clickLine(renderer, '普通段落')
  const undoneReady = await waitForDiagram()
  check('Mermaid 撤销编辑后恢复原图', undoneReady && await hasLabel('B'), `图表恢复=${undoneReady}`)

  // 图片/PDF 共用的整篇导出布局会重建装饰，返回编辑器后图表也必须还在。
  await evaluate(renderer, 'window.__colamdPrintExport.enter()')
  try {
    const inPrint = await waitForDiagram()
    check('Mermaid 图片/PDF 导出布局保留图表', inPrint && await hasLabel('B'), `导出布局中图表可见=${inPrint}`)
  } finally {
    await evaluate(renderer, 'window.__colamdPrintExport.exit()')
  }
  const afterExport = await waitForDiagram()
  check('Mermaid 导出结束后仍显示图表', afterExport, `图表恢复=${afterExport}`)

  await evaluate(renderer, SELECT_ALL)
  const copied = JSON.parse(await evaluate(renderer, COPY_PROBE))
  check('Mermaid 点击往返不改文档字节', copied.text === fixture(), `复制长度=${copied.text.length} 原文长度=${fixture().length}`)
  await clickLine(renderer, '普通段落')
}

async function checkCodeCursor(renderer) {
  await renderer.send('Emulation.setFocusEmulationEnabled', { enabled: true })
  const saved = await evaluate(renderer, 'document.body.className')
  for (const theme of ['light', 'dark', 'elegant', 'sepia', 'notion', 'bear', 'writer', 'solarized-dark', 'nord', 'gruvbox', 'dracula', 'midnight']) {
    for (const code of [true, false]) {
      await evaluate(renderer, `(() => {
        document.body.className = ${JSON.stringify(`theme-${theme}`)}
        const view = document.querySelector('.cm-content').cmTile.root.view
        const from = view.state.doc.toString().indexOf(${JSON.stringify(code ? 'const answer' : '普通段落')})
        view.dispatch({ selection: { anchor: from }, scrollIntoView: true })
        view.focus()
      })()`)
      await sleep(100)
      const colors = await evaluate(renderer, `(() => {
        const line = [...document.querySelectorAll('.cm-line')].find(el => el.textContent.includes(${JSON.stringify(code ? 'const answer' : '普通段落')}))
        return { cursor: getComputedStyle(document.querySelector('.cm-cursor-primary')).borderLeftColor,
          text: getComputedStyle(line).color }
      })()`)
      check(`${theme} ${code ? '代码块' : '正文'}光标使用对应文字色`, colors.cursor === colors.text, JSON.stringify(colors))
      // 拖放的插入竖线：走浏览器的拖拽事件，拖到这一行上不松手，取消后竖线和标记都要撤掉
      const point = await evaluate(renderer, `(() => {
        const line = [...document.querySelectorAll('.cm-line')].find(el => el.textContent.includes(${JSON.stringify(code ? 'const answer' : '普通段落')}))
        const r = line.getBoundingClientRect()
        return { x: Math.round(r.left + 30), y: Math.round(r.top + r.height / 2) }
      })()`)
      const data = { items: [{ mimeType: 'text/plain', data: 'x' }], dragOperationsMask: 1 }
      await renderer.send('Input.dispatchDragEvent', { type: 'dragEnter', ...point, data })
      await renderer.send('Input.dispatchDragEvent', { type: 'dragOver', ...point, data })
      await sleep(150)
      const drop = await evaluate(renderer, `(() => {
        const marker = document.querySelector('.cm-dropCursor')
        const line = [...document.querySelectorAll('.cm-line')].find(el => el.textContent.includes(${JSON.stringify(code ? 'const answer' : '普通段落')}))
        return { cursor: marker ? getComputedStyle(marker).borderLeftColor : null, text: getComputedStyle(line).color }
      })()`)
      check(`${theme} ${code ? '代码块' : '正文'}拖放竖线使用对应文字色`, drop.cursor === drop.text, JSON.stringify(drop))
      // CDP 的 dragCancel 不给页面发 dragleave，补一个，等同于拖出编辑区
      await renderer.send('Input.dispatchDragEvent', { type: 'dragCancel', ...point, data })
      await evaluate(renderer, `document.querySelector('.cm-content').dispatchEvent(new DragEvent('dragleave', { bubbles: true }))`)
      await sleep(100)
      if (code) {
        const leftover = JSON.parse(await evaluate(renderer, `JSON.stringify({ cursor: !!document.querySelector('.cm-dropCursor'), mark: !!document.querySelector('.cm-drop-in-code') })`))
        check(`${theme} 拖出代码块后不残留插入竖线与代码块标记`, !leftover.cursor && !leftover.mark, JSON.stringify(leftover))
      }
    }
  }
  await evaluate(renderer, `document.body.className = ${JSON.stringify(saved)}`)
}

/** 语法速查：单独开一次窗口量一遍（它和夹具不是同一份文档）。 */
async function checkCheatsheet() {
  const source = join(APP, 'resources', 'templates', 'cheatsheet.md')
  const child = spawn('npx', ['electron', launcher, source, `--user-data-dir=${join(WORK, 'udd-cheatsheet')}`,
    '--remote-debugging-port=0'
  ], { cwd: APP, stdio: 'ignore', detached: true })

  try {
    const port = await waitForDebugPort(join(WORK, 'udd-cheatsheet'), child)
    const page = await waitTarget(port, (t) => t.type === 'page' && /index\.html/.test(t.url))
    const renderer = await connect(page.webSocketDebuggerUrl)
    await renderer.send('Emulation.setFocusEmulationEnabled', { enabled: true })
    await renderer.send('Emulation.setDeviceMetricsOverride', {
      width: 1200, height: 3600, deviceScaleFactor: 1, mobile: false
    })
    for (let i = 0; i < 80; i++) {
      const measured = JSON.parse(await evaluate(renderer, CHEATSHEET_MEASURE))
      if (measured.fullyRendered && measured.headings >= 5) break
      await sleep(250)
    }
    // 图片和 Mermaid 是异步渲染的，机器忙的时候会晚一点。等它稳定再断言，
    // 不要睡一个固定时长（2026-09-26：连续跑测试时这里会假红）。
    let m = JSON.parse(await evaluate(renderer, CHEATSHEET_MEASURE))
    for (let i = 0; i < 60; i++) {
      if (m.imageLoaded === true && m.katex >= 2 && m.mermaid >= 1 && m.codeColors >= 4) break
      await sleep(250)
      m = JSON.parse(await evaluate(renderer, CHEATSHEET_MEASURE))
    }

    check('速查文档：整篇渲染', m.fullyRendered, `行数=${m.lines} 末尾已渲染=${m.fullyRendered}`)
    check('速查文档：图片加载', m.images >= 1 && m.imageLoaded === true,
      `图片=${m.images} 加载成功=${m.imageLoaded} src=${m.imageSrc}`)
    check('速查文档：公式渲染', m.katex >= 2, `katex=${m.katex}`)
    check('速查文档：脚注渲染', m.footnotes >= 1, `脚注=${m.footnotes}`)
    check('速查文档：HTML 块渲染', m.htmlBlocks >= 1, `HTML 块=${m.htmlBlocks}`)
    check('速查文档：图表渲染', m.mermaid >= 1, `mermaid svg=${m.mermaid}`)
    check('速查文档：代码着色', m.codeColors >= 4, `代码颜色种类=${m.codeColors}`)
    check('速查文档：标题与代码块渲染', m.headings >= 5 && m.codeLines >= 6,
      `标题=${m.headings} 代码块行=${m.codeLines}`)

    // 大选区的复制：CodeMirror 只为视口建 DOM，所以全选时拿不到完整的富文本口味，
    // 得在 copy 事件之后把整篇渲染出来补上。这条断言看的是**系统剪贴板**：
    // 补写发生在事件之后，事件里的 clipboardData 里没有它（2026-09-26 报的）。
    await renderer.send('Browser.grantPermissions', {
      origin: 'file://', permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite']
    }).catch(() => { /* Electron 里读剪贴板本来就放行 */ })
    await renderer.send('Emulation.clearDeviceMetricsOverride')
    await sleep(600)
    // 读剪贴板、以及让 CodeMirror 自己接住 ⌘A（而不是浏览器的全选），都要求这个窗口
    // 真的拿到焦点。窗口在屏幕外，点一次不一定拿得到，所以点到为止地重试。
    await renderer.send('Page.bringToFront')
    await sleep(300)
    const editorBox = JSON.parse(await evaluate(renderer, `(() => {
      const r = document.querySelector('#editor .cm-content').getBoundingClientRect()
      return JSON.stringify({ x: Math.round(r.left + 40), y: Math.round(r.top + 20) })
    })()`))
    let focused = false
    for (let i = 0; i < 8; i++) {
      for (const type of ['mousePressed', 'mouseReleased']) {
        await renderer.send('Input.dispatchMouseEvent', { type, x: editorBox.x, y: editorBox.y, button: 'left', clickCount: 1 })
      }
      await sleep(400)
      // 只看 document.hasFocus() 不够：窗口拿到了焦点，编辑器本身不一定拿到了。
      // 编辑器没拿到的话，浏览器会抢走 ⌘A 只选中已渲染的一段，读剪贴板也会被拒。
      focused = (await evaluate(renderer, `(() => {
        const el = document.activeElement
        return !!(el && el.closest && el.closest('#editor .cm-content'))
      })()`)) === true
      if (focused) break
    }
    const gaps = Number(await evaluate(renderer, `document.querySelectorAll('#editor .cm-gap').length`))
    await evaluate(renderer, `document.querySelector('#editor .cm-content').dispatchEvent(new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', metaKey: true, bubbles: true, cancelable: true }))`)
    const docBytes = readFileSync(source, 'utf8').length
    let eventData = { text: 0, html: 0 }
    let copied = {}
    let clip = ''
    // 合成的 ⌘A 有时会被浏览器抢走，只选中已渲染的那一段，选区就伸不到没渲染的地方。
    // 判据是复制出来的纯文本是不是整篇；不是就重新点回去、再来一遍。
    for (let attempt = 0; attempt < 4; attempt++) {
      await evaluate(renderer, `document.querySelector('#editor .cm-content').dispatchEvent(new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', keyCode: 65, which: 65, metaKey: true, bubbles: true, cancelable: true, composed: true }))`)
      await sleep(600)
      eventData = JSON.parse(await evaluate(renderer, `(() => {
        const data = new DataTransfer()
        const e = new ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true })
        document.querySelector('#editor .cm-content').dispatchEvent(e)
        return JSON.stringify({ text: data.getData('text/plain').length, html: data.getData('text/html').length })
      })()`))
      await sleep(1800)
      clip = ''
      for (let i = 0; i < 4; i++) {
        clip = await evaluate(renderer, `(async () => {
          try {
            const items = await navigator.clipboard.read()
            const types = items[0].types
            const html = types.includes('text/html') ? await (await items[0].getType('text/html')).text() : ''
            return JSON.stringify({ types, htmlLen: html.length, head: html.slice(0, 24) })
          } catch (error) { return JSON.stringify({ error: String(error.message) }) }
        })()`)
        if (!clip.includes('error')) break
        // 读系统剪贴板要求文档有焦点，焦点可能在等待里掉了。重新点一下再读，
        // 剪贴板里的内容已经写好，重读不会把它弄掉。
        await renderer.send('Page.bringToFront')
        await sleep(300)
        for (const type of ['mousePressed', 'mouseReleased']) {
          await renderer.send('Input.dispatchMouseEvent', { type, x: editorBox.x, y: editorBox.y, button: 'left', clickCount: 1 })
        }
        await sleep(600)
      }
      copied = JSON.parse(clip)
      if (eventData.text === docBytes && (copied.htmlLen ?? 0) > 2000) break
      // 选区没盖到整篇，点回编辑器重来
      for (const type of ['mousePressed', 'mouseReleased']) {
        await renderer.send('Input.dispatchMouseEvent', { type, x: editorBox.x, y: editorBox.y, button: 'left', clickCount: 1 })
      }
      await sleep(400)
    }
    check('大选区复制也带富文本口味',
      gaps > 0 && focused && eventData.html === 0 && (copied.types ?? []).includes('text/html') && copied.htmlLen > 2000,
      `占位=${gaps} 有焦点=${focused} 全文=${docBytes} 字节 事件里 html=${eventData.html} 纯文本=${eventData.text} 剪贴板=${clip}`)
  } finally {
    stopVerifyApp(join(WORK, 'udd-cheatsheet'))
  }
}

/**
 * 引用里的代码块：引用的底色和字色不能盖住代码块（v2.7.7 雅致主题里浅字落在浅底上，几乎看不见）。
 * 每套内置主题都量代码字与代码块底色的对比度，至少 4.5:1。
 */
async function checkQuotedCodeBlock(renderer) {
  const saved = await evaluate(renderer, 'document.body.className')
  for (const theme of ['light', 'dark', 'elegant', 'sepia', 'notion', 'bear', 'writer', 'solarized-dark', 'nord', 'gruvbox', 'dracula', 'midnight']) {
    const result = JSON.parse(await evaluate(renderer, `(async () => {
      document.body.className = ${JSON.stringify(`theme-${theme}`)}
      await new Promise((resolve) => setTimeout(resolve, 80))
      const line = [...document.querySelectorAll('#editor .cm-line')].find((el) => el.textContent.includes('npm run quoted'))
      if (!line) return JSON.stringify({ missing: true })
      const rgb = (value) => value.match(/[\\d.]+/g).slice(0, 3).map(Number)
      const lum = (value) => { const [r, g, b] = rgb(value).map((c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 }); return 0.2126 * r + 0.7152 * g + 0.0722 * b }
      const text = getComputedStyle(line).color
      const lineBg = getComputedStyle(line).backgroundColor
      const codeBg = getComputedStyle(line, '::after').backgroundColor
      const [hi, lo] = [lum(text), lum(codeBg)].sort((a, b) => b - a)
      return JSON.stringify({ text, codeBg, lineBg, quote: line.classList.contains('cm-md-blockquote'), contrast: Math.round((hi + 0.05) / (lo + 0.05) * 10) / 10 })
    })()`))
    check(`${theme} 引用里的代码块看得清`,
      !result.missing && result.quote && result.lineBg === 'rgba(0, 0, 0, 0)' && result.contrast >= 4.5, JSON.stringify(result))
  }
  await evaluate(renderer, `document.body.className = ${JSON.stringify(saved)}`)
}

/** 列表里的表格属于原列表项，空行和续段不能另起项目。 */
async function checkListTableExport(renderer) {
  const table = prefix => ['| 任务 | 状态 |', '| --- | --- |', '| 整理文档 | 已完成 |']
    .map(line => prefix + line).join('\n')
  const cases = [
    { name: '有序列表项包含说明、表格和续段', source: `7. 项目计划\n\n${table('   ')}\n\n   以上任务将在周五统一验收。\n`, tag: 'OL', start: 7, items: 1, owner: '项目计划', tail: '以上任务将在周五统一验收。' },
    { name: '有序列表保留下一项', source: `7. 前文\n\n${table('   ')}\n\n   后文\n\n8. 下一项\n`, tag: 'OL', start: 7, items: 2, owner: '前文', tail: '后文' },
    { name: '表格是列表项首块', source: `7. ${table('').replaceAll('\n', '\n   ')}\n\n   后文\n\n8. 下一项\n`, tag: 'OL', start: 7, items: 2, tail: '后文' },
    { name: '无序列表中的表格', source: `- 前文\n\n${table('  ')}\n\n  后文\n\n- 下一项\n`, tag: 'UL', items: 2, owner: '前文', tail: '后文' },
    { name: '嵌套列表结束后返回父项', source: `7. 父项\n\n   - 子项前文\n\n${table('     ')}\n\n     子项后文\n\n   父项后文\n\n8. 下一项\n`, tag: 'OL', start: 7, items: 2, owner: '子项前文', tail: '子项后文', parentTail: '父项后文' },
    { name: '引用中的有序列表', source: `> 7. 前文\n>\n${table('>    ')}\n>\n>    后文\n`, tag: 'OL', start: 7, items: 1, owner: '前文', tail: '后文', quote: true },
    { name: '引用中的说明和列表', source: `> 引用前文\n>\n> 7. 前文\n>\n${table('>    ')}\n>\n>    后文\n>\n> 引用后文\n`, tag: 'OL', start: 7, items: 1, owner: '前文', tail: '后文', quote: true, quoteText: ['引用前文', '引用后文'] },
    { name: '同项代码块和表格', source: `7. 前文\n\n   \x60\x60\x60js\n   const a = 1\n   \x60\x60\x60\n\n${table('   ')}\n\n   后文\n`, tag: 'OL', start: 7, items: 1, owner: '前文', tail: '后文', code: true },
    { name: '未缩进正文退出列表', source: `7. 前文\n\n${table('   ')}\n\n列表外正文\n`, tag: 'OL', start: 7, items: 1, owner: '前文', outside: '列表外正文' },
    { name: '同项两个表格', source: `7. 前文\n\n${table('   ')}\n\n   中段\n\n${table('   ')}\n\n   后文\n`, tag: 'OL', start: 7, items: 1, owner: '前文', tail: '后文', tables: 2 },
    { name: '同级列表切换类型', source: `7. 前文\n\n${table('   ')}\n\n- 无序下一组\n`, tag: 'OL', start: 7, items: 1, owner: '前文', nextList: true },
    { name: '表格内格式和空格子', source: '7. 前文\n\n   | 内容 | 备注 |\n   | :--- | ---: |\n   | **粗体** 与 [链接](https://example.com) | `代码` |\n   | a\\|b |  |\n\n   后文\n', tag: 'OL', start: 7, items: 1, owner: '前文', tail: '后文', format: true },
  ]
  await evaluate(renderer, `window.__listExportView = document.querySelector('#editor .cm-content').cmTile.root.view; window.__listExportState = __listExportView.state; true`)
  try {
    for (const sample of cases) {
      await evaluate(renderer, `(() => {
        const v = __listExportView
        v.setState(v.state.constructor.create({doc:${JSON.stringify(sample.source)},extensions:v.state.config.base}))
        v.dispatch({selection:{anchor:v.state.doc.length}})
        return true
      })()`)
      await sleep(120)
      const result = JSON.parse(await evaluate(renderer, `(() => {
        const v = __listExportView, original = v.state.doc.toString()
        const html = window.__colamdExportDocumentHTML()
        const root = document.createElement('div'); root.innerHTML = html
        const list = root.querySelector(${JSON.stringify(sample.tag.toLowerCase())})
        const tables = [...root.querySelectorAll('table')]
        const owner = tables[0]?.closest('li')
        const ownText = element => { if (!element) return ''; const copy = element.cloneNode(true); copy.querySelectorAll('ul,ol,table,pre').forEach(node=>node.remove()); return copy.textContent.trim() }
        const outside = [...root.querySelectorAll('p')].find(node=>node.textContent.includes(${JSON.stringify(sample.outside ?? '\u0000')}))
        v.dispatch({selection:{anchor:0,head:v.state.doc.length}})
        const selected = JSON.stringify(v.state.selection.toJSON())
        const clipboard = new DataTransfer()
        v.contentDOM.dispatchEvent(new ClipboardEvent('copy',{clipboardData:clipboard,bubbles:true,cancelable:true}))
        const copied = document.createElement('div'); copied.innerHTML = clipboard.getData('text/html')
        return JSON.stringify({html,tag:list?.tagName,start:Number(list?.getAttribute('start')??1),items:list?.querySelectorAll(':scope > li').length,
          tables:tables.length,allOwned:tables.every(node=>!!node.closest('li')),owner:ownText(owner),
          order:!!owner && owner.innerHTML.indexOf('<table') < owner.innerHTML.lastIndexOf(${JSON.stringify(sample.tail ?? '</table>')}),
          parent:ownText(owner?.parentElement?.closest('li')),quoted:!!list?.closest('blockquote'),quoteText:list?.closest('blockquote')?.textContent??'',
          code:!!owner?.querySelector('pre > code'),codeText:owner?.querySelector('pre > code')?.textContent,
          empty:[...root.querySelectorAll('li')].filter(node=>!node.textContent.trim()&&!node.querySelector('table,img,pre')).length,
          outside:!!outside && !outside.closest('li'),nextList:root.lastElementChild?.tagName === 'UL',
          format:!!owner?.querySelector('td strong')&&!!owner?.querySelector('td a[href="https://example.com"]')&&!!owner?.querySelector('td code')&&owner.textContent.includes('a|b'),
          copiedTables:copied.querySelectorAll('table').length,copiedOwned:[...copied.querySelectorAll('table')].every(node=>!!node.closest('li')),
          copyUnchanged:v.state.doc.toString()===original&&JSON.stringify(v.state.selection.toJSON())===selected,
          sourceUnchanged:v.state.doc.toString()===${JSON.stringify(sample.source)}
        })
      })()`))
      check(`${sample.name}：列表类型和项目数量`, result.tag === sample.tag && result.items === sample.items && (!sample.start || result.start === sample.start), JSON.stringify(result))
      check(`${sample.name}：表格保持原项目归属`, result.tables === (sample.tables ?? 1) && result.allOwned && (!sample.owner || result.owner.includes(sample.owner)) && (!sample.tail || result.owner.includes(sample.tail)) && (!sample.tail || result.order), result.html)
      check(`${sample.name}：不生成空项目、不改源码`, result.empty === 0 && result.sourceUnchanged, result.html)
      check(`${sample.name}：整段复制保留表格归属`, result.copiedTables === (sample.tables ?? 1) && result.copiedOwned && result.copyUnchanged, result.html)
      if (sample.parentTail) check(`${sample.name}：续文回到父项目`, result.parent.includes(sample.parentTail) && !result.owner.includes(sample.parentTail), result.html)
      if (sample.quote) check(`${sample.name}：引用层级保留`, result.quoted && (sample.quoteText ?? []).every(text=>result.quoteText.includes(text)), result.html)
      if (sample.code) check(`${sample.name}：代码仍为代码块`, result.code && result.codeText.includes('const a = 1') && !result.codeText.includes('\x60\x60\x60'), result.html)
      if (sample.outside) check(`${sample.name}：列表外正文不被吞入`, result.outside, result.html)
      if (sample.nextList) check(`${sample.name}：新列表独立`, result.nextList, result.html)
      if (sample.format) check(`${sample.name}：单元格格式保持`, result.format, result.html)
    }
    const nested = '7. 父项\n   - 子项甲\n   - 子项乙\n\n8. 下一项\n'
    for (const reverse of [false, true]) {
      const from = nested.indexOf('子项乙'), to = nested.indexOf('下一项') + 3
      const result = JSON.parse(await evaluate(renderer, `(() => {
        const v = __listExportView
        v.setState(v.state.constructor.create({doc:${JSON.stringify(nested)},extensions:v.state.config.base}))
        v.dispatch({selection:{anchor:${reverse ? to : from},head:${reverse ? from : to}}})
        const selection = JSON.stringify(v.state.selection.toJSON())
        const data = new DataTransfer()
        v.contentDOM.dispatchEvent(new ClipboardEvent('copy',{clipboardData:data,bubbles:true,cancelable:true}))
        const root = document.createElement('div'); root.innerHTML = data.getData('text/html')
        const list = root.querySelector(':scope > ol')
        return JSON.stringify({html:root.innerHTML,start:Number(list?.getAttribute('start')),items:list?.querySelectorAll(':scope > li').length,
          nested:!!list?.firstElementChild?.querySelector('ul > li'),unselected:root.textContent.includes('父项')||root.textContent.includes('子项甲'),
          unchanged:v.state.doc.toString()===${JSON.stringify(nested)}&&JSON.stringify(v.state.selection.toJSON())===selection})
      })()`))
      check(`从子项目跨到父级下一项${reverse ? '反向' : '正向'}复制保留结构但不补文字`, result.start === 7 && result.items === 2 && result.nested && !result.unselected && result.unchanged, result.html)
    }
    const continuation = '- 甲\n  续行\n- 乙\n'
    await evaluate(renderer, `(() => {
      const v = __listExportView
      v.setState(v.state.constructor.create({doc:${JSON.stringify(continuation)},extensions:v.state.config.base}))
      v.dispatch({selection:{anchor:2,head:v.state.doc.length}})
      return true
    })()`)
    const continuationResult = JSON.parse(await evaluate(renderer, `(() => {
      const root = document.createElement('div'); root.innerHTML = window.__colamdExportDocumentHTML()
      const data = new DataTransfer()
      __listExportView.contentDOM.dispatchEvent(new ClipboardEvent('copy',{clipboardData:data,bubbles:true,cancelable:true}))
      const copied = document.createElement('div'); copied.innerHTML = data.getData('text/html')
      return JSON.stringify({html:root.innerHTML,copy:copied.innerHTML,
        exported:root.querySelectorAll('ul > li').length===2&&!!root.querySelector('ul > li > br'),
        copied:copied.querySelectorAll('ul > li').length===2&&!!copied.querySelector('ul > li > br')})
    })()`))
    check('同一列表项的续行导出保留换行', continuationResult.exported, continuationResult.html)
    check('续行跨到下一项复制保留换行', continuationResult.copied, continuationResult.copy)
    const ordinary = '  保留段首空格\n\n> 引用第一行\n> 引用第二行\n'
    const ordinaryResult = JSON.parse(await evaluate(renderer, `(() => {
      const v = __listExportView
      v.setState(v.state.constructor.create({doc:${JSON.stringify(ordinary)},extensions:v.state.config.base}))
      v.dispatch({selection:{anchor:v.state.doc.length}})
      const root = document.createElement('div'); root.innerHTML = window.__colamdExportDocumentHTML()
      return JSON.stringify({html:root.innerHTML,paragraph:root.querySelector(':scope > p')?.textContent,
        quoted:[...root.querySelectorAll('blockquote > p')].map(node=>node.textContent),unchanged:v.state.doc.toString()===${JSON.stringify(ordinary)}})
    })()`))
    check('列表外段落保留行首空格', ordinaryResult.paragraph === '  保留段首空格' && ordinaryResult.unchanged, ordinaryResult.html)
    check('普通引用保留段落边界', JSON.stringify(ordinaryResult.quoted) === JSON.stringify(['引用第一行','引用第二行']), ordinaryResult.html)
    for (const [name, source, expected, copied] of [
      // 从头选到尾是选中了整个块，复制和导出一样保留最外层的引用与列表
      ['引用每层有独立结构', '> 甲\n>\n> > 乙\n>\n> 丙', '<blockquote><p>甲</p><blockquote><p>乙</p></blockquote><p>丙</p></blockquote>', '<blockquote><p>甲</p><blockquote><p>乙</p></blockquote><p>丙</p></blockquote>'],
      ['整选多层引用保留内层', '> > 甲\n> >\n> > 乙', '<blockquote><blockquote><p>甲</p><p>乙</p></blockquote></blockquote>', '<blockquote><blockquote><p>甲</p><p>乙</p></blockquote></blockquote>'],
      ['列表项内的引用留在原项', '- 甲\n\n  > 乙', '<ul><li><p>甲</p><blockquote><p>乙</p></blockquote></li></ul>', '<ul><li><p>甲</p><blockquote><p>乙</p></blockquote></li></ul>'],
      ['缩进代码保持字面内容和换行', '    7. 甲\n    9. 乙', '<pre><code>7. 甲\n9. 乙</code></pre>', null],
      ['没有闭合围栏时保留最后一行', '`\x60\x60\n甲\n乙', '<pre><code>甲\n乙</code></pre>', null],
      ['转义引用符号只输出正文字符', '> > \\> 甲', '<blockquote><blockquote><p>&gt; 甲</p></blockquote></blockquote>', null],
      ['列表里的代码只保留代码自己的缩进', '- 甲\n\n  ```\n  \tT1\n    T2\n  ```', '<ul><li><p>甲</p><pre><code>\tT1\n  T2</code></pre></li></ul>', null],
      ['引用里的代码保留制表符', '> 甲\n>\n> ```\n> \tT\n> ```', '<blockquote><p>甲</p><pre><code>\tT</code></pre></blockquote>', null],
      ['正文制表符保留留白，零宽保护字符不导出', '\u200b\t首\n\n中\t间', '<p><span style="white-space: pre">\t</span>首</p><p>中<span style="white-space: pre">\t</span>间</p>', null],
    ]) {
      const got = await evaluate(renderer, `(() => {
        const v = __listExportView, source = ${JSON.stringify(source)}
        v.setState(v.state.constructor.create({ doc: source, extensions: v.state.config.base }))
        const html = window.__colamdExportDocumentHTML()
        v.dispatch({ selection: { anchor: 0, head: source.length } })
        const data = new DataTransfer()
        v.contentDOM.dispatchEvent(new ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true }))
        return { html, copied: data.getData('text/html').replace('<meta name="generator" content="ColaMD">', ''), source: v.state.doc.toString() }
      })()`)
      check(name, got.html === expected && (copied === null || got.copied === copied) && got.source === source, JSON.stringify(got))
    }
    const mixed = '> - 父文\n>\n>   > - 子文\n>   > - 次文'
    const mixedResult = await evaluate(renderer, `(() => {
      const v = __listExportView, doc = ${JSON.stringify(mixed)}
      v.setState(v.state.constructor.create({ doc, extensions: v.state.config.base }))
      const html = window.__colamdExportDocumentHTML()
      v.dispatch({ selection: { anchor: doc.indexOf('父文'), head: doc.length } })
      const data = new DataTransfer()
      v.contentDOM.dispatchEvent(new ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true }))
      return { html, copied: data.getData('text/html').replace('<meta name="generator" content="ColaMD">', '') }
    })()`)
    check('列表包引用再包列表时保留两个子项',
      mixedResult.html === '<blockquote><ul><li><p>父文</p><blockquote><ul><li>子文</li><li>次文</li></ul></blockquote></li></ul></blockquote>', mixedResult.html)
    check('局部复制省略外层列表及引用后，内层的两个子项仍独立',
      mixedResult.copied === '<p>父文</p><blockquote><ul><li>子文</li><li>次文</li></ul></blockquote>', mixedResult.copied)
  } finally {
    await evaluate(renderer, `__listExportView.setState(__listExportState); delete window.__listExportState; delete window.__listExportView; true`)
  }
}

/**
 * 打字手感：日常最常用的那几下手，量的是**按完之后屏幕上和文件里留下了什么**。
 *
 * 2026-11-07 橘子发过一场火：「输入 #xxx 的时候标题的格式就渲染了，我还没点空格呢，
 * 而且点冒号的时候，后面的格式就丢了，还有列表格式，回车，删除，各种丢格式」。
 * 这几条都是自己写的交互攒出来的，所以现在退回 CodeMirror 官方命令（lang-markdown
 * 的 insertNewlineContinueMarkup / deleteMarkupBackward），只留「行首退格先拆标记」
 * 这一层薄薄的外壳，并用下面的断言钉住。
 *
 * 单独一个窗口：打字会把文档改掉，不能和夹具那些静态断言挤在同一份文档里。
 */
async function checkTyping() {
  const source = join(WORK, 'typing.md')
  writeFileSync(source, '')
  const child = spawn('npx', ['electron', 'scripts/offscreen-window.cjs', source,
    `--user-data-dir=${join(WORK, 'udd-typing')}`, '--remote-debugging-port=0'
  ], { cwd: APP, stdio: 'ignore', detached: true })

  try {
    const port = await waitForDebugPort(join(WORK, 'udd-typing'), child)
    const page = await waitTarget(port, (t) => t.type === 'page' && /index\.html/.test(t.url))
    const renderer = await connect(page.webSocketDebuggerUrl)
    await renderer.send('Emulation.setFocusEmulationEnabled', { enabled: true })
    await renderer.send('Page.bringToFront')
    for (let i = 0; i < 60; i++) {
      if (await evaluate(renderer, `!!document.querySelector('#editor .cm-content')`)) break
      await sleep(250)
    }
    const box = JSON.parse(await evaluate(renderer, `(() => {
      const r = document.querySelector('#editor .cm-content').getBoundingClientRect()
      return JSON.stringify({ x: Math.round(r.left + 40), y: Math.round(r.top + 12) })
    })()`))
    let focused = false
    for (let i = 0; i < 6 && !focused; i++) {
      for (const type of ['mousePressed', 'mouseReleased']) {
        await renderer.send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 })
      }
      await sleep(300)
      focused = await evaluate(renderer, `document.activeElement === document.querySelector('#editor .cm-content')`)
    }
    check('打字窗口拿到焦点', focused === true, String(focused))

    const docText = () => evaluate(renderer, `document.querySelector('.cm-content').cmTile.root.view.state.doc.toString()`)
    const insert = async (text) => {
      await renderer.send('Input.insertText', { text })
      await sleep(260)
    }
    const clearDoc = async () => {
      await pressKey(renderer, 'a', 'KeyA', 65, 4)
      await pressKey(renderer, 'Backspace', 'Backspace', 8)
      await pressKey(renderer, 'Backspace', 'Backspace', 8)
    }
    const lineClasses = async () => JSON.parse(await evaluate(renderer, `JSON.stringify([...document.querySelectorAll('#editor .cm-line')].map((l) => l.className))`))
    const textColorOf = (needle) => evaluate(renderer, `(() => {
      const walker = document.createTreeWalker(document.querySelector('#editor .cm-content'), NodeFilter.SHOW_TEXT)
      let node
      while ((node = walker.nextNode())) {
        if (node.textContent.includes(${JSON.stringify(needle)})) return getComputedStyle(node.parentElement).color
      }
      return null
    })()`)

    // 1. 空格没落下之前不该当标题（CommonMark 把孤零零一个 `#` 也算空标题）
    await insert('#')
    const hashClasses = await lineClasses()
    check('只打一个 # 还不是标题', !hashClasses.some((c) => c.includes('atxheading')) && (await docText()) === '#',
      `行类=${JSON.stringify(hashClasses)} 文档=${JSON.stringify(await docText())}`)
    await insert(' 一级')
    check('打出空格才成为标题', (await lineClasses()).some((c) => c.includes('atxheading1')),
      `行类=${JSON.stringify(await lineClasses())} 文档=${JSON.stringify(await docText())}`)

    // 2. 标题前一次退格变回普通段落（不要留下 `#标题` 这种半截状态）
    await pressKey(renderer, 'Home', 'Home', 36)
    await pressKey(renderer, 'Backspace', 'Backspace', 8)
    check('标题前退格一次变回段落', (await docText()) === '一级', JSON.stringify(await docText()))

    // 3. 引用里回车和顶层一样新起一段：中间隔一行空 `>` 作分隔，新段带 `> `（屏幕上是引用，文件里也得是）
    await clearDoc()
    await insert('> 引用')
    await pressKey(renderer, 'Enter', 'Enter', 13)
    check('引用里回车自动续 >', (await docText()) === '> 引用\n>\n> ', JSON.stringify(await docText()))
    // 每行露出几个 `>`：只有整个引用块还没有字时才露，引用里分段的空 `>` 行照常藏
    // （段落排版把分段的空 `>` 行收成段距，不再单独占一行）
    const quoteMarks = async (text) => JSON.parse(await evaluate(renderer, `(() => {
      const view = document.querySelector('.cm-content').cmTile.root.view
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: ${JSON.stringify(text)} }, selection: { anchor: 0 } })
      return JSON.stringify([...document.querySelectorAll('#editor .cm-line')].map((l) => l.querySelectorAll('.cm-md-quotemark').length))
    })()`))
    check('引用里回车后的空 > 行不露 >', JSON.stringify(await quoteMarks('> 引用\n> ')) === '[0,0]', JSON.stringify(await quoteMarks('> 引用\n> ')))
    for (const [label, text, expected] of [
      ['刚打出的 > 露出来', '>', [1]],
      ['刚打出的 > 加空格仍露出来', '> ', [1]],
      ['只有空 > 的引用都露出来', '>\n>', [1, 1]],
      ['两段引用之间的空 > 不露', '> 第一段\n>\n> 第二段', [0, 0]],
      ['引用开头的空 > 不露', '>\n> 正文', [0, 0]],
      ['嵌套引用刚打出的内层 > 露出来', '> 甲\n> >', [0, 1]],
      ['嵌套引用分段的空 > 不露', '> > 甲\n> >\n> > 乙', [0, 0]],
      ['列表里的引用分段不露 >', '- > 甲\n  >\n  > 乙', [0, 0]],
    ]) {
      const got = await quoteMarks(text)
      check(label, JSON.stringify(got) === JSON.stringify(expected), `文档=${JSON.stringify(text)} 每行露出的 >=${JSON.stringify(got)}`)
    }
    await clearDoc()

    // 4. 列表行行首退格：拆标记，不要把上一行和这一行粘起来
    await insert('- 甲')
    await pressKey(renderer, 'Enter', 'Enter', 13)
    await insert('乙')
    await pressKey(renderer, 'Enter', 'Enter', 13)
    await insert('丙')
    await pressKey(renderer, 'Home', 'Home', 36)
    await pressKey(renderer, 'Backspace', 'Backspace', 8)
    check('列表非首项行首退格成上一项续段，不把两行粘起来', (await docText()) === '- 甲\n- 乙\n\n  丙', JSON.stringify(await docText()))
    await clearDoc()

    // 5. 有序列表：回车续号；非首项行首退格合并为上一项续段，首项行首退格取消格式且下面归 1.
    await insert('1. 甲')
    await pressKey(renderer, 'Enter', 'Enter', 13)
    await insert('乙')
    await pressKey(renderer, 'Enter', 'Enter', 13)
    await insert('丙')
    check('有序列表回车自动续号', (await docText()) === '1. 甲\n2. 乙\n3. 丙', JSON.stringify(await docText()))
    await pressKey(renderer, 'Home', 'Home', 36)
    await pressKey(renderer, 'Backspace', 'Backspace', 8)
    check('有序列表非首项行首退格成上一项续段', (await docText()) === '1. 甲\n2. 乙\n\n   丙', JSON.stringify(await docText()))
    await pressKey(renderer, 'ArrowUp', 'ArrowUp', 38)
    await pressKey(renderer, 'ArrowUp', 'ArrowUp', 38)
    await pressKey(renderer, 'Home', 'Home', 36)
    await pressKey(renderer, 'Backspace', 'Backspace', 8)
    check('有序列表首项行首退格取消格式且下方归 1.', (await docText()) === '甲\n1. 乙\n\n   丙', JSON.stringify(await docText()))
    await clearDoc()

    // 6. 空条目上再按一次回车：退出列表，和后面的正文隔开。
    await insert('- 甲')
    await pressKey(renderer, 'Enter', 'Enter', 13)
    await pressKey(renderer, 'Enter', 'Enter', 13)
    check('空列表项上回车退出列表', (await docText()) === '- 甲\n\n', JSON.stringify(await docText()))
    await insert('正文')
    const exitedClasses = await lineClasses()
    check('退出列表后打的是普通段落', (await docText()) === '- 甲\n\n正文' && !exitedClasses.at(-1).includes('cm-md-li'),
      `文档=${JSON.stringify(await docText())} 行类=${JSON.stringify(exitedClasses)}`)
    await pressKey(renderer, 'Enter', 'Enter', 13)
    await insert('第二段')
    const nextParaClasses = await lineClasses()
    check('退出列表后继续回车仍然是普通段落',
      (await docText()) === '- 甲\n\n正文\n\n第二段' && !nextParaClasses.at(-1).includes('cm-md-li'),
      `文档=${JSON.stringify(await docText())} 行类=${JSON.stringify(nextParaClasses)}`)
    await clearDoc()

    // 6b. 有序列表退出后打普通段落，再敲 `1.` 过程态不提前重排也不跨段续号
    await insert('1. 甲')
    await pressKey(renderer, 'Enter', 'Enter', 13)
    await insert('乙')
    await pressKey(renderer, 'Enter', 'Enter', 13)
    await pressKey(renderer, 'Enter', 'Enter', 13)
    await insert('普通正文')
    await pressKey(renderer, 'Enter', 'Enter', 13)
    await insert('1.')
    const pendingNumClasses = await lineClasses()
    check('敲 1. 尚未敲空格时不提前重排也不缩进',
      (await docText()) === '1. 甲\n2. 乙\n\n普通正文\n\n1.' && !pendingNumClasses.at(-1).includes('cm-md-li'),
      `文档=${JSON.stringify(await docText())} 行类=${JSON.stringify(pendingNumClasses)}`)
    await insert(' 新表')
    check('隔了普通正文再起有序列表从 1. 开始',
      (await docText()) === '1. 甲\n2. 乙\n\n普通正文\n\n1. 新表' && (await lineClasses()).at(-1).includes('cm-md-li-0'),
      `文档=${JSON.stringify(await docText())} 行类=${JSON.stringify(await lineClasses())}`)
    await clearDoc()

    // 7. 链接后面打中文冒号：后半行不能一起变成链接
    await insert('看这个 https://example.com/a：后面还有 **粗体**')
    const urlColor = await textColorOf('https://example')
    const tailColor = await textColorOf('后面还有')
    const bodyColor = await evaluate(renderer, `getComputedStyle(document.querySelector('#editor .cm-content')).color`)
    check('链接后面打中文冒号，后半行保持正文色', tailColor === bodyColor && urlColor !== bodyColor,
      `链接=${urlColor} 后半行=${tailColor} 正文=${bodyColor}`)

    // 8. 超一屏文档（含 .cm-gap）拖选普通段落与视口内复制（#201）：不触发全文重算与整篇异步导出
    const longDoc = Array.from({ length: 180 }, (_, idx) => `第 ${idx + 1} 段**粗体**普通正文内容，用来撑出视口外的虚拟滚动间隙。`).join('\n\n')
    const longCopyProbe = JSON.parse(await evaluate(renderer, `(() => {
      const v = document.querySelector('#editor .cm-content').cmTile.root.view
      v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: ${JSON.stringify(longDoc)} }, selection: { anchor: 0 } })
      const hasGap = !!v.contentDOM.querySelector('.cm-gap')
      const field = v.state.config.base.flat(Infinity).find((ext) => ext && typeof ext === 'object' && 'init' in ext && 'update' in ext && String(ext.create || ext.init).includes('buildDecorations'))
      v.dispatch({ selection: { anchor: 2, head: 14 } })
      const data = new DataTransfer()
      const ev = new ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true })
      v.contentDOM.dispatchEvent(ev)
      return JSON.stringify({
        hasGap,
        defaultPrevented: ev.defaultPrevented,
        plain: data.getData('text/plain'),
        html: data.getData('text/html')
      })
    })()`))
    check('超一屏文档视口内选字直接同步复制（不被 .cm-gap 误判）',
      longCopyProbe.hasGap === true &&
      longCopyProbe.defaultPrevented === true &&
      longCopyProbe.plain.includes('粗体') &&
      longCopyProbe.html.includes('<strong>粗体</strong>'),
      JSON.stringify(longCopyProbe))
  } finally {
    stopVerifyApp(join(WORK, 'udd-typing'))
    try { process.kill(child.pid, 'SIGKILL') } catch { /* 已退出 */ }
  }
}

function main() {
  return (async () => {
    mkdirSync(WORK, { recursive: true })
    if (process.argv.includes('--typing-only')) {
      await checkTyping()
      reportChecks()
      return
    }
    const source = join(WORK, 'features.md')
    writeFileSync(source, fixture(), 'utf8')
    writeFileSync(join(WORK, 'pixel.png'), PIXEL_PNG)

    const child = spawn('npx', ['electron', launcher, source, `--user-data-dir=${udd}`,
      '--remote-debugging-port=0'
    ], { cwd: APP, stdio: 'ignore', detached: true })

    let fullChecksComplete = false
    try {
      const port = await waitForDebugPort(udd, child)
      const page = await waitTarget(port, (t) => t.type === 'page' && /index\.html/.test(t.url))
      const renderer = await connect(page.webSocketDebuggerUrl)
      // CodeMirror 只为**视口内**的行建 DOM。夹具比一屏长，视口不高的话下半段根本不在
      // DOM 里，会被误判成「没渲染」。先把视口撑到能装下整篇，再量。
      await renderer.send('Emulation.setDeviceMetricsOverride', {
        width: 1200, height: 2600, deviceScaleFactor: 1, mobile: false
      })
      // 等到**这份夹具**真的进了编辑器。只数行数不够：认错了文档时它照样满屏是行，
      // 后面会红一片看不懂的断言（2026-09-26 碰上过一次，18 条一起红）。
      // 片段用正文里的字：属性区一旦按 #138 藏起来，"功能验收" 就不在 DOM 里了。
      let loaded = false
      for (let i = 0; i < 80; i++) {
        const ok = await evaluate(renderer,
          `(() => { const el = document.querySelector('#editor .cm-content'); return el ? el.textContent.includes('一级标题') : false })()`)
        if (ok === true) { loaded = true; break }
        await sleep(250)
      }
      check('夹具已加载', loaded, `编辑器里有没有这份夹具：${loaded}`)
      await checkCodeCursor(renderer)
      if (process.argv.includes('--cursor-only')) {
        reportChecks()
        return
      }
      if (process.argv.includes('--list-export-only')) {
        await checkListTableExport(renderer)
        reportChecks()
        return
      }
      // mermaid 是异步画的，多等一会儿
      await sleep(2500)

      await checkSourceShortcut(renderer)
      await checkMermaidRestoration(renderer)
      if (process.argv.includes('--mermaid-only')) {
        reportChecks()
        return
      }
      const m = JSON.parse(await evaluate(renderer, MEASURE))

      check('标题渲染', m.headings.h1 >= 1 && m.headings.h2 >= 1, `h1=${m.headings.h1} h2=${m.headings.h2}`)
      check('标题标记隐藏', m.headings.raw === false, `行里还看得到 #: ${m.headings.raw}`)
      check('行内格式渲染', m.inline.strong >= 1 && m.inline.em >= 1 && m.inline.strike >= 1 && m.inline.code >= 1,
        `strong=${m.inline.strong} em=${m.inline.em} strike=${m.inline.strike} code=${m.inline.code}`)
      check('行内格式标记隐藏', m.inline.raw === false, `还看得到原始标记: ${m.inline.raw}`)
      check('==高亮== 渲染', m.inline.highlight >= 1, `highlight=${m.inline.highlight}`)
      check('时间戳不被当成 emoji 染色', m.timestamp.colors.length === 1,
        `颜色=${JSON.stringify(m.timestamp.colors)} 片段=${JSON.stringify(m.timestamp.spans)}`)
      await checkQuotedCodeBlock(renderer)
      check('链接可点（带地址）', m.link.anchors >= 1, `带 data-href 的元素=${m.link.anchors}`)
      check('链接不露源码', m.link.brackets === false, `行内容: ${m.link.url}`)
      check('本地图片渲染', m.image.imgs >= 1 && m.image.naturalWidth > 0,
        `img=${m.image.imgs} naturalWidth=${m.image.naturalWidth} src=${m.image.src}`)
      check('列表圆点', m.list.bullets >= 3, `bullets=${m.list.bullets}`)
      check('列表的文字、圆点和序号都是正文色，不压灰',
        m.list.ulTextColor === m.list.bodyColor && m.list.olTextColor === m.list.bodyColor &&
          m.list.bulletColor === m.list.bodyColor && m.list.markColor === m.list.bodyColor,
        `无序文字=${m.list.ulTextColor} 有序文字=${m.list.olTextColor} 圆点=${m.list.bulletColor} 序号=${m.list.markColor} 正文=${m.list.bodyColor}`)
      check('嵌套列表缩进', m.list.nested >= 1, `嵌套行=${m.list.nested}`)
      check('嵌套行只带自己那一层的类',
        (m.list.nestedClass ?? '').includes('cm-md-li-1') && !(m.list.nestedClass ?? '').includes('cm-md-li-0'),
        `嵌套行类=${m.list.nestedClass}`)
      check('待办复选框', m.list.tasks >= 2 && m.list.checked >= 1, `tasks=${m.list.tasks} checked=${m.list.checked}`)
      check('表格渲染', m.table.tables >= 1 && m.table.cells >= 2,
        `表格=${m.table.tables} cells=${m.table.cells}`)
      check('表格格子里的 <br/> 画成换行', m.table.brs >= 1, `<br> 个数=${m.table.brs}`)
      check('表格格子里的图片画出来', m.table.imgs >= 1, `格子里 img 个数=${m.table.imgs}`)
      // #197：格子里的 `$\delta$` 要画成公式，不能把美元符号留在字上
      check('表格格子里的公式渲染（#197）',
        m.table.math >= 1 && m.table.mathErrors === 0
          && !(m.table.cellTexts ?? []).some((t) => t.includes('$')),
        `格子 katex=${m.table.math} 失败=${m.table.mathErrors} 格子=${JSON.stringify((m.table.cellTexts ?? []).filter((t) => t.includes('$')))}`)
      // #161：CommonMark 里 `_` 不能跨在词中间生效。`local_upload / external_api`
      // 是两个普通单词，不能被读成一句斜体，连下划线都不能丢。
      const ems = m.table.ems ?? []
      const cellTexts = m.table.cellTexts ?? []
      check('词中下划线不当斜体（#161）',
        ems.length === 1 && ems[0] === '真斜体' && cellTexts.some((t) => t.includes('local_upload / external_api'))
          && cellTexts.some((t) => t.includes('snake_case_name')),
        `斜体=${JSON.stringify(ems)} 格子=${JSON.stringify(cellTexts.filter((t) => t.includes('_')).slice(0, 3))}`)
      check('引用渲染', m.quote.count >= 1 && m.quote.raw === false, `count=${m.quote.count} 露 >: ${m.quote.raw}`)
      check('引用文字用正文色，不压灰', m.quote.textColor === m.list.bodyColor,
        `引用=${m.quote.textColor} 正文=${m.list.bodyColor}`)
      check('加粗与删除线不换颜色，跟正文同色',
        m.inline.strongColor === m.list.bodyColor && m.inline.strikeColor === m.list.bodyColor,
        `加粗=${m.inline.strongColor} 删除线=${m.inline.strikeColor} 正文=${m.list.bodyColor}`)
      check('分隔线渲染', m.hr.count >= 1, `hr=${m.hr.count}`)
      check('公式渲染', m.math.katex >= 2, `katex=${m.math.katex} block=${m.math.block} error=${m.math.error}`)
      check('Mermaid 渲染', m.mermaid.ready >= 1 && m.mermaid.svg >= 1,
        `ready=${m.mermaid.ready} svg=${m.mermaid.svg} failed=${m.mermaid.failed}`)
      check('代码块底色', m.code.lines >= 3, `codeblock 行=${m.code.lines}`)
      check('代码围栏不露源码', m.code.fenceVisible === false, `正文里还看得到围栏: ${m.code.fenceVisible}`)
      check('代码语法高亮', m.code.tokens >= 8 && m.code.colors >= 4,
        `token=${m.code.tokens} 颜色种类=${m.code.colors} 样例 ${m.code.sample}`)
      check('语言名压淡', m.code.langLabel >= 1, `语言名标注=${m.code.langLabel}`)
      check('代码块复制按钮', m.code.copyButton >= 1, `按钮数=${m.code.copyButton}`)
      // #154：底色压在选区层上面，代码块里选中就看不到高亮。判据是层序：
      // 行自己的底色必须透明，底色画在 z-index 更小（更靠下）的伪元素上。
      check('代码块底色不压住选区（#154）',
        m.code.lineBg === 'rgba(0, 0, 0, 0)' && m.code.underBg !== 'rgba(0, 0, 0, 0)' &&
        Number(m.code.underZ) < Number(m.code.selLayerZ),
        `行底色=${m.code.lineBg} 底层底色=${m.code.underBg} 底层 z=${m.code.underZ} 选区层 z=${m.code.selLayerZ}`)
      check('属性区阅读时不占位置', m.frontmatter.visible === 0,
        `属性区行数=${m.frontmatter.count} 有高度的=${m.frontmatter.visible}`)
      check('脚注渲染', m.footnote.refs >= 1, `refs=${m.footnote.refs} 露源码=${m.footnote.raw}`)
      check('脚注悬停预览', m.footnote.previewCard >= 1, `预览卡片=${m.footnote.previewCard}`)
      check('HTML 块渲染', m.html.rendered >= 1, `rendered=${m.html.rendered} 露源码=${m.html.raw}`)
      // 行内成对标签的 color 生效（#125）：中间的文字必须是红的。
      check('行内 HTML 的 color 生效（#125）', m.inlineColor === 'rgb(255, 0, 0)',
        `红色的字 computed color=${m.inlineColor}`)
      check('导出的 HTML 是语义标签',
        m.exportHtml.strong && m.exportHtml.em && m.exportHtml.anchor && m.exportHtml.list &&
        m.exportHtml.code && m.exportHtml.table && m.exportHtml.quote && m.exportHtml.heading,
        `strong=${m.exportHtml.strong} em=${m.exportHtml.em} a=${m.exportHtml.anchor} ul=${m.exportHtml.list} pre=${m.exportHtml.code} table=${m.exportHtml.table} quote=${m.exportHtml.quote} h1=${m.exportHtml.heading}`)
      check('导出的 HTML 保留网页、锚点和相对链接，未知协议只保留文字', m.exportHtml.safeLinks)
      check('导出的 HTML 代码块不残留收尾反引号', m.exportHtml.codeFenceFree === true, 'pre code 里无 ``` 残留')
      // #199：块级 widget 不能用上下外边距占位，且屏幕上每一行的位置必须等于 CodeMirror
      // 记的位置，否则鼠标点正文时光标落到下一行。
      check('块级 widget 的占位与光标定位一致（#199）',
        m.layout.count >= 2 && m.layout.worst < 1 && m.layout.rows.every((r) => r.margin === '0px/0px'),
        `widget=${m.layout.count} 最大偏差=${m.layout.worst}px ${m.layout.rows.map((r) => `${r.cls}:位置差=${r.gap}:高度差=${r.heightGap}`).join(' ')}`)
      check('导出的 HTML 不带编辑器结构',
        m.exportHtml.cmClass === false && m.exportHtml.cmLine === false && m.exportHtml.frontmatter === false,
        `cm-md 类名残留=${m.exportHtml.cmClass}[${m.exportHtml.cmClassNames}] cm-line 残留=${m.exportHtml.cmLine} 属性区残留=${m.exportHtml.frontmatter}`)
      check('导出的 HTML 保留 Mermaid 图表', m.exportHtml.mermaid === true, 'HTML 中缺少编辑器已渲染的 SVG')
      check('导出的 HTML 带图片', m.exportHtml.img === true, `img=${m.exportHtml.img} 长度=${m.exportHtml.size}`)
      check('HTML 列表首层顶格、每层 1.5em、正文悬挂 1.05em',
        m.exportHtml.listGeometry.every(([marker, text], depth) =>
          marker === depth * 24 && Math.abs(text - marker - 16.8) < 0.02), JSON.stringify(m.exportHtml.listGeometry))
      check('HTML 导出代码文字沿用编辑器配色', m.exportHtml.codeColor.exported === m.exportHtml.codeColor.editor,
        `导出=${m.exportHtml.codeColor.exported} 编辑器=${m.exportHtml.codeColor.editor}`)

      // ─── #138 那一批：阅读体验的退化 ─────────────────────────────────────────

      // #138-4：被替换掉的块（表格、图、图片、公式、HTML）点一下要能进去改。
      //
      // 判据改过三次：2.6 是「点完替换块消失、源码露出来」；2026-10-06 改成「源码哪一行都
      // 不露」，于是判成「点一下排版还在」；**2026-10-15 按 #153 定成：块级 widget 例外**。
      // 表格、图、HTML 块、块公式是把**整段源码**换成渲染结果的，光标落进去之后打出来的字
      // 写进的是被盖住的源码，不露出来就是盲打（#153 报的就是点表格打字把表格敲散）。
      // 图片不在这一列：它的源码只有一行，本来就贴在眼前。
      // 三个坑都踩过了：①mermaid 是异步画的（走隐藏 iframe，还有 400ms 防抖）；
      // ②把字符打在点击处会把 markdown 语法敲坏（表格那一行就散了），所以先按 End 再打字，
      // 只动行尾；③**一边滚一边等会把它等死**——上面那几条断言做过导出，整篇重渲染过一遍，
      // mermaid 需要重新画，而每 250ms 滚 260px 会让那一行反复进出视口，防抖永远凑不满。
      // 这台机器的视口是 3600px 高，整篇都在里面，等就够了，不用滚。
      // mermaid 在这一步等不到（未查明：同一条流水线上它先是渲染好的，见「Mermaid 渲染」，
      // 走到这里却查不到，等 15 秒也不回来；单独开窗实测导出前后它都好好的，所以在夹具这个
      // 场景里是测试自身的问题）。它的渲染另有两条断言盯着，别在这里继续耗时间。
      const waitFor = async (selector) => {
        for (let i = 0; i < 30; i++) {
          if (Number(await evaluate(renderer, `document.querySelectorAll('${selector}').length`)) > 0) return true
          await sleep(500)
        }
        return false
      }
      const clickBox = async (box) => {
        for (const type of ['mousePressed', 'mouseReleased']) {
          if (!box.x) break
          await renderer.send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 })
        }
        await sleep(400)
      }

      const tableAppeared = await waitFor('.cm-md-table-header')
      await clickBox(JSON.parse(await evaluate(renderer, `(() => {
        const cell = document.querySelectorAll('.cm-md-table-row')[2]?.querySelectorAll('.cm-md-table-cell')[1]
        if (!cell) return JSON.stringify({ x: 0, y: 0 })
        const r = cell.getBoundingClientRect()
        return JSON.stringify({ x: Math.round(r.left + 14), y: Math.round(r.top + r.height / 2) })
      })()`)))
      check('点击单元格后保持表格布局', tableAppeared && Number(await evaluate(renderer,
        `document.querySelectorAll('.cm-md-table-header').length`)) === 1)
      await renderer.send('Input.insertText', { text: 'Z' })
      await sleep(1600)
      const typedCell = readFileSync(source, 'utf8').split('\n').find((l) => l.includes('乙三')) ?? ''
      check('直接编辑只改变点到的单元格',
        /Z\s*乙三/.test(typedCell) && typedCell.trim().startsWith('|') && typedCell.trim().endsWith('|'),
        `点到的行=${JSON.stringify(typedCell)}`)
      await pressKey(renderer, 'z', 'KeyZ', 90, 4)
      await sleep(1600)
      const undoneCell = readFileSync(source, 'utf8').split('\n').find((l) => l.includes('乙三')) ?? ''
      check('撤销恢复单元格内容', !/Z\s*乙三/.test(undoneCell), `撤销后=${JSON.stringify(undoneCell)}`)
      await clickLine(renderer, '行内公式')
      check('离开单元格后保持表格布局', Number(await evaluate(renderer, `document.querySelectorAll('.cm-md-table-header').length`)) === 1)

      // 图片：点一下排版要还在（它的源码就一行，不露）
      {
        const appeared = await waitFor('.cm-md-image')
        // 按点之前的张数比，不写死 1：固件里图片不止一张（#157 那个链接包图的回归样例）
        const imagesBefore = Number(await evaluate(renderer, `document.querySelectorAll('.cm-md-image').length`))
        await clickBox(JSON.parse(await evaluate(renderer, `(() => {
          const el = document.querySelector('.cm-md-image')
          if (!el) return JSON.stringify({ x: 0, y: 0 })
          const r = el.getBoundingClientRect()
          return JSON.stringify({ x: Math.round(r.left + 12), y: Math.round(r.top + 8) })
        })()`)))
        const afterClick = Number(await evaluate(renderer, `document.querySelectorAll('.cm-md-image').length`))
        await pressKey(renderer, 'End', 'End', 35)
        await renderer.send('Input.insertText', { text: 'Z' })
        await sleep(500)
        const afterTyping = Number(await evaluate(renderer, `document.querySelectorAll('.cm-md-image').length`))
        await pressKey(renderer, 'z', 'KeyZ', 90, 4)
        await sleep(400)
        check('图片点一下不再翻成源码',
          appeared && imagesBefore > 0 && afterClick === imagesBefore && afterTyping === imagesBefore,
          `渲染块出现=${appeared} 点前=${imagesBefore} 点完=${afterClick} 行尾打字后=${afterTyping}`)
      }

      // 2026-10-08 报：鼠标拖选不到引用块和表格里的文字。这一组用真鼠标事件拖一遍，
      // 看浏览器层真的选中了什么。普通段落当对照组：它要也不动，问题就不在块上，
      // 而在我们自己的鼠标处理把拖动吃掉了。
      const dragAcross = async (token, offset) => {
        const box = JSON.parse(await evaluate(renderer, `(() => {
          const line = [...document.querySelectorAll('#editor .cm-line')].find((l) => l.textContent.includes(${JSON.stringify(token)}))
          if (!line) return 'null'
          const r = line.getBoundingClientRect()
          const x1 = Math.round(r.left + (${offset ?? 6}))
          return JSON.stringify({ x1, x2: Math.round(r.right - 6), y: Math.round(r.top + r.height / 2) })
        })()`))
        if (!box) return { found: false, text: '' }
        await renderer.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x1, y: box.y, button: 'left', clickCount: 1 })
        for (let i = 1; i <= 8; i++) {
          const x = Math.round(box.x1 + ((box.x2 - box.x1) * i) / 8)
          await renderer.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y: box.y, button: 'left', buttons: 1 })
        }
        await renderer.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x2, y: box.y, button: 'left', clickCount: 1 })
        await sleep(250)
        const text = await evaluate(renderer, `window.getSelection().toString()`)
        return { found: true, text: text ?? '' }
      }
      const drags = {}
      for (const [key, token, offset] of [
        ['paragraph', '普通段落，含', 6],
        ['quote', '引用文字', 6],
        ['table', '列甲', 6],
        ['code', 'const answer = 42', 6],
      ]) {
        drags[key] = await dragAcross(token, offset)
      }
      console.log(`\n拖选实测：${JSON.stringify(Object.fromEntries(Object.entries(drags).map(([k, v]) => [k, v.text.slice(0, 40)])))}\n`)

      // 同一个问题的另两种手法：双击选词、从上一行拖跨进引用块。
      const doubleClickWord = async (token) => {
        const box = JSON.parse(await evaluate(renderer, `(() => {
          const line = [...document.querySelectorAll('#editor .cm-line')].find((l) => l.textContent.includes(${JSON.stringify(token)}))
          if (!line) return 'null'
          const r = line.getBoundingClientRect()
          return JSON.stringify({ x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) })
        })()`))
        if (!box) return ''
        for (const type of ['mousePressed', 'mouseReleased']) {
          await renderer.send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 2 })
        }
        await sleep(250)
        return (await evaluate(renderer, `window.getSelection().toString()`)) ?? ''
      }
      const quoteWord = await doubleClickWord('引用文字')
      const paraWord = await doubleClickWord('普通段落，含')
      console.log(`\n双击选词：引用块=${JSON.stringify(quoteWord)} 普通段落=${JSON.stringify(paraWord)}\n`)
      check('双击引用块里的词能选中', quoteWord.length > 0 && quoteWord.includes('引用'),
        `引用块双击选中=${JSON.stringify(quoteWord)}，普通段落双击选中=${JSON.stringify(paraWord)}`)
      check('拖选普通段落能选中（对照组）', (drags.paragraph.text ?? '').includes('普通段落'),
        `选中=${JSON.stringify(drags.paragraph.text.slice(0, 60))}`)
      check('拖选引用块的文字能选中（2026-10-08 报）', (drags.quote.text ?? '').includes('引用文字'),
        `选中=${JSON.stringify(drags.quote.text.slice(0, 60))}`)
      // 直接编辑的表格也必须支持浏览器原生拖选。
      check('拖选表格里的文字', (drags.table.text ?? '').includes('列甲'),
        `选中=${JSON.stringify(drags.table.text.slice(0, 60))}`)
      check('拖选代码块里的文字', (drags.code.text ?? '').includes('const answer'),
        `选中=${JSON.stringify(drags.code.text.slice(0, 60))}`)

      // #138-5 与 #143：面板打开之后正文必须让开它那一列，而且在剩下的可见区域里居中。
      // 面板是一列浮在窗口上的纸（position: fixed），它不占布局，所以「可见区域」只能靠
      // 窗口减掉面板那一列算出来。这里不动真实的开关状态，只把面板元素显示出来量几何，
      // 免得把「面板默认收起」这件事写进用户的设置里。
      const panelGeometry = async () => JSON.parse(await evaluate(renderer, `(() => {
        const content = document.querySelector('#editor .cm-content').getBoundingClientRect()
        const panel = document.getElementById('file-panel').getBoundingClientRect()
        const left = panel.left <= 4
        const visible = left
          ? { left: panel.right, right: window.innerWidth }
          : { left: 0, right: panel.left }
        return JSON.stringify({
          left: Math.round(left),
          contentLeft: Math.round(content.left),
          contentRight: Math.round(content.right),
          visibleLeft: Math.round(visible.left),
          visibleRight: Math.round(visible.right),
        })
      })()`))
      const measureColumn = async (bodyClass) => {
        await evaluate(renderer, `(() => {
          const panel = document.getElementById('file-panel')
          panel.dataset.wasHidden = panel.hidden ? '1' : ''
          panel.hidden = false
          document.body.classList.add('show-file-panel')
          ${bodyClass ? `document.body.classList.add('${bodyClass}')` : ''}
          return true
        })()`)
        await sleep(400)
        const m = await panelGeometry()
        await evaluate(renderer, `(() => {
          const panel = document.getElementById('file-panel')
          panel.hidden = panel.dataset.wasHidden === '1'
          delete panel.dataset.wasHidden
          document.body.classList.remove('show-file-panel')
          ${bodyClass ? `document.body.classList.remove('${bodyClass}')` : ''}
          return true
        })()`)
        await sleep(200)
        return m
      }
      const describeColumn = (m) => {
        const side = m.left ? '左' : '右'
        return `面板在${side}：正文 ${m.contentLeft}~${m.contentRight}，可见 ${m.visibleLeft}~${m.visibleRight}`
      }
      const clearsPanel = (m) => m.contentRight <= m.visibleRight + 1 && m.contentLeft >= m.visibleLeft - 1
      const centeredInVisible = (m) => Math.abs((m.contentLeft - m.visibleLeft) - (m.visibleRight - m.contentRight)) <= 2
      for (const [dockClass, label] of [[null, '右'], ['panel-left', '左']]) {
        const m = await measureColumn(dockClass)
        check(`面板在${label}：正文不钻到面板底下（#143）`, clearsPanel(m), describeColumn(m))
        check(`面板在${label}：正文在可见区域里居中（#138-5）`, centeredInVisible(m), describeColumn(m))
      }

      // #137：大纲不能把代码块里的 `#` 当成标题。
      // 文件面板默认是收起的（manualHidden 默认真），先按它的开关把它打开。
      await evaluate(renderer, `(() => {
        if (document.getElementById('file-panel').hidden) document.getElementById('file-toggle-btn').click()
        document.getElementById('file-panel-outline').click()
        return true
      })()`)
      await sleep(500)
      const outlineTexts = JSON.parse(await evaluate(renderer,
        `JSON.stringify([...document.querySelectorAll('#outline-list button')].map((b) => b.textContent))`))
      const outlineDiag = JSON.parse(await evaluate(renderer, `JSON.stringify({
        panelHidden: document.getElementById('file-panel').hidden,
        listHidden: document.getElementById('outline-list').hidden,
        rows: document.getElementById('outline-list').children.length,
        active: document.getElementById('file-panel-outline').className
      })`))
      check('大纲不吃代码块里的 #',
        outlineTexts.includes('一级标题') && !outlineTexts.some((t) => t.includes('不该进大纲')),
        `大纲条目=${JSON.stringify(outlineTexts)} 诊断=${JSON.stringify(outlineDiag)}`)
      await evaluate(renderer, `document.getElementById('file-panel-files').click()`)
      await sleep(200)

      // #138-3：查找。按 ⌘F 应该弹出我们自己的面板，敲进去应该真的高亮到。
      for (const type of ['rawKeyDown', 'keyUp']) {
        await renderer.send('Input.dispatchKeyEvent', { type, key: 'f', code: 'KeyF', windowsVirtualKeyCode: 70, modifiers: 4 })
      }
      await sleep(500)
      const searchPanelVisible = await evaluate(renderer,
        `(() => { const p = document.querySelector('.search-panel'); return !!(p && p.getBoundingClientRect().height > 0) })()`)
      await evaluate(renderer, `(() => {
        const input = document.querySelector('.search-input')
        if (!input) return false
        input.value = '一级标题'
        input.dispatchEvent(new Event('input', { bubbles: true }))
        return true
      })()`)
      await sleep(600)
      const searchMatches = Number(await evaluate(renderer,
        `document.querySelectorAll('#editor .search-match, #editor .search-match-current').length`))
      const searchCount = await evaluate(renderer,
        `(() => { const el = document.querySelector('.search-count'); return el ? el.textContent : null })()`)
      check('查找能弹面板', searchPanelVisible === true, `面板可见=${searchPanelVisible}`)
      check('查找能高亮到', searchMatches >= 1, `匹配数=${searchMatches} 面板计数=${searchCount}`)

      // 按「下一个」正文要跟着跳（2026-10-03 报的：计数在走，界面不动）。
      // 量这一条必须把视口压回一屏高：验收脚本平时把视口撑到 2600，整篇都渲染出来，
      // 那种情况下每个匹配项都在视野里，滚动是空操作，断言永远不会红。
      await renderer.send('Emulation.setDeviceMetricsOverride', {
        width: 1200, height: 700, deviceScaleFactor: 1, mobile: false
      })
      await sleep(400)
      await evaluate(renderer, `(() => {
        const input = document.querySelector('.search-input')
        input.value = 'NEEL'
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })()`)
      await sleep(600)
      await evaluate(renderer, `(() => {
        const btns = [...document.querySelectorAll('.search-btn')]
        const next = btns.find((b) => (b.title || '').includes('下') || (b.title || '').includes('N')) || btns[1]
        next.click()
      })()`)
      let jump = null
      for (let i = 0; i < 25; i++) {
        jump = JSON.parse(await evaluate(renderer, SEARCH_JUMP))
        if (jump.count === '2/2' && jump.scrollTop > 0 && jump.currentVisible === true) break
        await sleep(200)
      }
      check('按「下一个」正文跟着跳', jump.count === '2/2' && jump.scrollTop > 0 && jump.currentVisible === true,
        `计数=${jump.count} 滚动量=${jump.scrollTop} 当前项在DOM里=${jump.currentInDom} 在视野内=${jump.currentVisible} 位置=${JSON.stringify(jump.rect)}`)
      await renderer.send('Emulation.setDeviceMetricsOverride', {
        width: 1200, height: 2600, deviceScaleFactor: 1, mobile: false
      })
      await sleep(300)
      await evaluate(renderer, `(() => { const p = document.querySelector('.search-panel'); if (p) p.remove() })()`)

      // #136：光标停在待办那一行时，复选框不该变回 `- [ ]`。
      await clickLine(renderer, '待办未完成')
      const taskOnActive = JSON.parse(await evaluate(renderer, `(() => {
        const line = [...document.querySelectorAll('#editor .cm-line')].find((l) => l.textContent.includes('待办未完成'))
        return JSON.stringify({
          checkbox: line ? line.querySelectorAll('.cm-md-task, input[type=checkbox]').length : -1,
          text: line ? line.textContent : null
        })
      })()`))
      check('光标停在待办行仍显示复选框', taskOnActive.checkbox >= 1,
        `复选框=${taskOnActive.checkbox} 行=${JSON.stringify(taskOnActive.text)}`)

      // 点一下把光标放到那一行，再用键盘选中整行
      await clickLine(renderer, '普通段落')
      await pressKey(renderer, 'Home', 'Home', 36)
      await pressKey(renderer, 'End', 'End', 35, 8)
      const copy = JSON.parse(await evaluate(renderer, COPY_PROBE))
      const paragraphs = (copy.html.match(/<p>/g) ?? []).length
      check('复制带富文本口味', /<strong/.test(copy.html) && copy.handled === true,
        `text/html 长度=${copy.html.length} 有处理器=${copy.handled} 诊断=${JSON.stringify(copy.diag)}`)
      check('复制的一行不被拆成多段', paragraphs === 1, `段落数=${paragraphs} html=${copy.html.slice(0, 160)}`)
      check('复制不带编辑器结构', copy.html !== '' && !copy.html.includes('cm-md-') && !copy.html.includes('cm-line'),
        `text/html: ${copy.html.slice(0, 120)}`)
      // 纯文本口味给的是**原文**（markdown 本身），不是洗过的文字：
      // 粘到 Typora 或另一个编辑器里，拿到的必须是能继续编辑的 markdown。
      check('复制的纯文本是原文',
        copy.text.includes('**加粗**') && copy.text.includes('==高亮=='),
        `text/plain: ${JSON.stringify(copy.text)}`)


      // 全选复制：CodeMirror 只为视口内的行建 DOM，选区伸到没渲染的地方时
      // 浏览器选区被夹在已渲染的那一段里，所以这里必须拿到整篇。
      await evaluate(renderer, SELECT_ALL)
      await sleep(300)
      const whole = JSON.parse(await evaluate(renderer, COPY_PROBE))
      // 不比逐字节相等：前面的断言会真的改文档（比如点一下待办复选框），拿原文去比就是假红。
      // 这条要证明的是「整篇都拿到了」——长度对得上、头尾都在、中间那段 HTML 块也在。
      const fixtureText = fixture()
      check('全选复制拿到整篇',
        whole.text.length === fixtureText.length &&
        whole.text.startsWith(fixtureText.slice(0, 40)) &&
        whole.text.endsWith(fixtureText.slice(-40)) &&
        whole.text.includes('块</div>'),
        `复制到 ${whole.text.length} 字节，原文 ${fixtureText.length} 字节，` +
        `头=${whole.text.startsWith(fixtureText.slice(0, 40))} 尾=${whole.text.endsWith(fixtureText.slice(-40))} ` +
        `中段=${whole.text.includes('块</div>')}`)

      // 空行只是段落分隔，不许变成 `<p><br></p>`：粘到 Typora 里段落之间会多一行
      //（2026-10-06 报的）。用全选那一份 HTML 看，不用另造选区。
      const gapParagraphs = (whole.html.match(/<p>/g) ?? []).length
      check('复制的 HTML 里空行不留空段落',
        !/<p>\s*<br\s*\/?>\s*<\/p>/i.test(whole.html) && gapParagraphs >= 3,
        `段落数=${gapParagraphs} 空段落=${/<p>\s*<br\s*\/?>\s*<\/p>/i.test(whole.html)} html=${whole.html.slice(0, 200)}`)
      const listTags = (html, tag) => [
        (html.match(new RegExp(`<${tag}(?=[ >])`, 'g')) ?? []).length,
        (html.match(new RegExp(`</${tag}>`, 'g')) ?? []).length,
      ]
      const unbalanced = ['ul', 'ol', 'li'].filter((tag) => {
        const [open, close] = listTags(whole.html, tag)
        return open !== close
      })
      check('复制的 HTML 列表结构合法',
        whole.html !== '' && unbalanced.length === 0 && !/<(ul|ol)>(?!<li>)/.test(whole.html),
        `不配对的标签=${unbalanced.join(',') || '无'} html=${whole.html.slice(0, 200)}`)

      // 有序列表的序号：文件里的数就是屏幕上的数。没编辑过就照文件显示（1./3./4.），
      // 增删列表项时把序号写回文件（list-renumber.ts）。曾经试过只改屏幕、不动文件，
      // 被否了：屏幕一旦和文件不一样，复制出去、在 Obsidian 里打开就露馅（2026-10-06）。
      const shownNumbers = JSON.parse(await evaluate(renderer, `JSON.stringify(
        ['有序项一', '有序项二', '有序项三'].map((t) => {
          const line = [...document.querySelectorAll('#editor .cm-line')].find((l) => l.textContent.includes(t))
          return line ? line.textContent : null
        }))`))
      check('序号照文件显示',
        JSON.stringify(shownNumbers) === JSON.stringify(['1. 有序项一', '3. 有序项二', '4. 有序项三']),
        `屏幕上=${JSON.stringify(shownNumbers)}`)
      check('导出的 HTML 记住有序列表的起点',
        whole.html.includes('<ol start="5">') && whole.html.includes('<li>起点为五'),
        `起点那一段=${JSON.stringify(whole.html.slice(Math.max(0, whole.html.indexOf('起点为五') - 30), whole.html.indexOf('起点为五') + 8))}`)

      // 用户报的那一幕：三行有序列表删掉中间一行。屏幕、文件、复制出来的东西必须一致。
      await clickLine(renderer, '有序项二')
      await pressKey(renderer, 'Home', 'Home', 36)
      await pressKey(renderer, 'ArrowDown', 'ArrowDown', 40, 8)
      await pressKey(renderer, 'Backspace', 'Backspace', 8)
      await sleep(400)
      const afterDelete = await evaluate(renderer, `JSON.stringify(
        ['有序项一', '有序项三'].map((t) => {
          const line = [...document.querySelectorAll('#editor .cm-line')].find((l) => l.textContent.includes(t))
          return line ? line.textContent : null
        }))`)
      await evaluate(renderer, SELECT_ALL)
      await sleep(300)
      const deletedSource = JSON.parse(await evaluate(renderer, COPY_PROBE)).text
      check('删掉一项后序号写回文件',
        afterDelete === JSON.stringify(['1. 有序项一', '2. 有序项三']) &&
        deletedSource.includes('2. 有序项三') && !deletedSource.includes('有序项二'),
        `删完屏幕上=${afterDelete} 删完文件里=${JSON.stringify(deletedSource.split('\n').filter((l) => l.includes('有序项')))}`)

      // 撤销一步：删掉的那一项和写回去的序号一起回来，不能只回来一半
      await pressKey(renderer, 'z', 'KeyZ', 90, 4)
      await sleep(500)
      await evaluate(renderer, SELECT_ALL)
      await sleep(300)
      const undoneSource = JSON.parse(await evaluate(renderer, COPY_PROBE)).text
      check('撤销一步回到改前',
        undoneSource.includes('3. 有序项二') && undoneSource.includes('4. 有序项三'),
        `撤销后=${JSON.stringify(undoneSource.split('\n').filter((l) => l.includes('有序项')))}`)

      const perf = await measureKeys(renderer)
      check('30 次光标移动 < 1200ms', perf < 1200, `${perf}ms`)

      // 真鼠标点一下待办复选框：源码里那个 `[ ]` 要变成 `[x]`。
      // 渲染之后源码看不见（被复选框盖住了），所以看「已勾选的数量」是不是多了一个。
      const checkedBefore = await evaluate(renderer, `document.querySelectorAll('.cm-md-task-checked').length`)
      const box = JSON.parse(await evaluate(renderer, `(() => {
        const el = document.querySelector('.cm-md-task')
        if (!el) return JSON.stringify({ x: 0, y: 0 })
        const r = el.getBoundingClientRect()
        return JSON.stringify({ x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) })
      })()`))
      for (const type of ['mousePressed', 'mouseReleased']) {
        if (!box.x) break
        await renderer.send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 })
      }
      await sleep(400)
      const checkedAfter = await evaluate(renderer, `document.querySelectorAll('.cm-md-task-checked').length`)
      // 勾选数必须正好变一个（点的是哪个状态就朝哪个方向变），这样夹具里那一项
      // 之前有没有被别的断言勾过都不影响结论。
      check('点击待办能勾选', Math.abs(Number(checkedAfter) - Number(checkedBefore)) === 1,
        `点击前已勾=${checkedBefore} 点击后=${checkedAfter} 坐标=${box.x},${box.y}`)

      // #164：复选框只在它自己身上响应。以前看的是「离行左边缘 24px 以内」，
      // 点复选框右边、行首空白都会把钩切过去，想在行首补字的人会莫名其妙勾上。
      const beside = JSON.parse(await evaluate(renderer, `(() => {
        const el = document.querySelector('.cm-md-task')
        if (!el) return JSON.stringify({ x: 0, y: 0 })
        const r = el.getBoundingClientRect()
        return JSON.stringify({ x: Math.round(r.right + 6), y: Math.round(r.top + r.height / 2) })
      })()`))
      const checkedBesideBefore = await evaluate(renderer, `document.querySelectorAll('.cm-md-task-checked').length`)
      for (const type of ['mousePressed', 'mouseReleased']) {
        if (!beside.x) break
        await renderer.send('Input.dispatchMouseEvent', { type, x: beside.x, y: beside.y, button: 'left', clickCount: 1 })
      }
      await sleep(350)
      const checkedBesideAfter = await evaluate(renderer, `document.querySelectorAll('.cm-md-task-checked').length`)
      check('点复选框旁边的空白不勾选（#164）', checkedBesideBefore === checkedBesideAfter,
        `点击前=${checkedBesideBefore} 点击后=${checkedBesideAfter} 坐标=${beside.x},${beside.y}`)

      // #164：左右键跨过复选框前缀的行为（原子区间）在真窗口里验过：从文字里
      // 往左第一下到文字前，第二下直接到行首，不会停在 `[ ]` 方框之间或 `]` 与
      // 正文之间。不写成断言，是因为它需要向编辑器里插字符再撤销，而夹具里的
      // 那几行在视口外时 clickLine 定位不到，稳定性不如人看一遍。

      // 列表缩进：Tab 把这一行缩进一级，Shift+Tab 退回来。
      // 判据分两层：光标在行上时看**源码文本**（多/少两个空格），移开光标后看**渲染层级**
      // （`cm-md-li-1` 有没有出现），后者证明这不只是空格变多了。
      await clickLine(renderer, '无序项二')
      // 光标在行上时看到的是**源码**（`- 无序项二`）；移开光标后这一行会被画成圆点，
      // 所以基准必须在点进去之后再取。
      const beforeIndent = await docLine(renderer, '无序项二')
      await pressKey(renderer, 'Tab', 'Tab', 9)
      const afterIndent = await docLine(renderer, '无序项二')
      await clickLine(renderer, '无序项一')
      const nestedClass = await lineClass(renderer, '无序项二')
      check('Tab 缩进列表项',
        afterIndent === '  ' + beforeIndent &&
        (nestedClass ?? '').includes('cm-md-li-1') && !(nestedClass ?? '').includes('cm-md-li-0'),
        `前=${JSON.stringify(beforeIndent)} 后=${JSON.stringify(afterIndent)} 移开光标后的类=${nestedClass}`)

      await clickLine(renderer, '无序项二')
      await pressKey(renderer, 'Tab', 'Tab', 9, 8)
      const backIndent = await docLine(renderer, '无序项二')
      await clickLine(renderer, '无序项一')
      const backClass = await lineClass(renderer, '无序项二')
      check('Shift+Tab 退回一级',
        backIndent === beforeIndent && !(backClass ?? '').includes('cm-md-li-1'),
        `退回后=${JSON.stringify(backIndent)} 类=${backClass}`)

      // 缩进出来的子列表要**从 1 重新数**（#2026-10-25：Tab 缩进有序项，序号跟着父级
      // 往下数，屏幕上先是 1. 2. 3. 然后突然接 3. 4.）。
      // 用「起点为五/六」这一组：外层起始编号是 5，缩进再退回去正好原地往返，
      // 不会把别的断言依赖的文本改掉。
      // 缩进出来的子列表要**从 1 重新数**，而且必须真的缩成子列表（#2026-10-25：Tab 缩进有序项，
      // 序号跟着父级往下数，屏幕上先是 1. 2. 3. 然后突然接 3. 4.）。两个原因叠在一起：
      // 子列表的序号得从 1 起，而且 `1. ` 占三列，只插两个空格的子列表在 markdown 里
      // 压根没成层（还是同一个列表的第二项）。
      // 用「起点为五/六」这一组：外层起始编号是 5，缩进再退回去正好原地往返，
      // 不会把别的断言依赖的文本改掉。
      await clickLine(renderer, '起点为六')
      const orderedBefore = await docLine(renderer, '起点为六')
      await pressKey(renderer, 'Tab', 'Tab', 9)
      const orderedNested = await docLine(renderer, '起点为六')
      const orderedClass = await lineClass(renderer, '起点为六')
      check('缩进进子列表时序号从 1 重新数',
        orderedNested === '    1. 起点为六' && (orderedClass ?? '').includes('cm-md-li-1'),
        `缩进前=${JSON.stringify(orderedBefore)} 缩进后=${JSON.stringify(orderedNested)}`)
      await pressKey(renderer, 'Tab', 'Tab', 9, 8)
      const orderedBack = await docLine(renderer, '起点为六')
      await clickLine(renderer, '起点为五')
      check('退回一级后序号跟着外层排好',
        orderedBack === orderedBefore,
        `退回后=${JSON.stringify(orderedBack)} 期望=${JSON.stringify(orderedBefore)}`)

      // 多位序号缩进成 `1.` 时序号变短，光标要留在原来那个字前面，接着打字不能错位。
      const caretDoc = '9. 父项\n10. 子项\n'
      await evaluate(renderer, `(() => {
        window.__caretView = document.querySelector('#editor .cm-content').cmTile.root.view
        window.__caretState = __caretView.state
        __caretView.setState(__caretState.constructor.create({ doc: ${JSON.stringify(caretDoc)}, extensions: __caretState.config.base }))
        __caretView.dispatch({ selection: { anchor: ${caretDoc.indexOf('子项') + 1} } })
        __caretView.focus()
      })()`)
      try {
        await pressKey(renderer, 'Tab', 'Tab', 9)
        await renderer.send('Input.insertText', { text: 'X' })
        await sleep(200)
        const caretText = await evaluate(renderer, '__caretView.state.doc.toString()')
        check('多位序号缩进后打字仍落在原位置', caretText === '9. 父项\n    1. 子X项\n', JSON.stringify(caretText))
      } finally {
        await evaluate(renderer, `__caretView.setState(__caretState); delete window.__caretView; delete window.__caretState`)
      }

      // 深色主题下选中文字不能被选区色盖住（2026-10-04 报的）。
      await clickLine(renderer, '待办未完成')
      await pressKey(renderer, 'Home', 'Home', 36)
      await pressKey(renderer, 'End', 'End', 35, 8)
      await sleep(400)
      // 色带是 CodeMirror 自己画的图层，第一下量的时候可能还没进 DOM（焦点与重排的时序）。
      // 量不到就重新选一次再量，不能拿 null 当结论（2026-10-07 连续跑时假红过）。
      let selection = JSON.parse(await evaluate(renderer, SELECTION_READABILITY))
      for (let i = 0; i < 6 && selection.band === null; i++) {
        await clickLine(renderer, '待办未完成')
        await pressKey(renderer, 'Home', 'Home', 36)
        await pressKey(renderer, 'End', 'End', 35, 8)
        await sleep(400)
        selection = JSON.parse(await evaluate(renderer, SELECTION_READABILITY))
      }
      check('深色主题下选中文字仍看得清',
        selection.contrast !== null && selection.contrast >= 3 &&
        selection.band === selection.variable,
        `色带=${selection.band} 主题变量=${selection.variable} 底色=${selection.page} 合成后=${selection.effective} 文字=${selection.text} 对比度=${selection.contrast}`)

      // 渲染模式：任何一行都不露源码，但照旧能编辑（2026-10-06 定的）。
      // 返回 JSON 字符串：evaluate 带 returnByValue，返回对象会被 JSON.parse 咬成
      // "[object Object]"（第一次跑就是这么挂的）。
      const RENDER_STATE = `(() => {
        const content = document.querySelector('#editor .cm-content')
        const source = document.getElementById('source-editor')
        return JSON.stringify({
          markers: document.querySelectorAll('#editor .cm-md-marker').length,
          editable: content ? content.isContentEditable : null,
          text: content ? content.textContent.length : -1,
          sourceVisible: source ? source.classList.contains('visible') : null,
          sourceText: source ? source.value : null,
        })
      })()`
      // 光标落在带 **加粗** 的那一行：以前这一行会露源码，现在它也得是干净的。
      await clickLine(renderer, '加粗')
      await sleep(300)
      const clean = JSON.parse(await evaluate(renderer, RENDER_STATE))
      check('渲染模式：光标所在行也不露源码', clean.markers === 0, `marker=${clean.markers}`)
      check('渲染模式：照旧能编辑', clean.editable === true, `contenteditable=${clean.editable}`)
      await renderer.send('Input.insertText', { text: 'X' })
      await sleep(300)
      const typed = JSON.parse(await evaluate(renderer, RENDER_STATE))
      check('渲染模式：打字仍然落进正文', typed.text === clean.text + 1,
        `正文长度 ${clean.text} → ${typed.text}`)
      await pressKey(renderer, 'z', 'KeyZ', 90, 4)
      await sleep(300)
      // 要改标记就去源码模式：整篇都是源码，回来之后渲染照旧是干净的。
      await evaluate(renderer, `(() => { document.getElementById('source-toggle-btn').click(); return true })()`)
      await sleep(500)
      const inSource = JSON.parse(await evaluate(renderer, RENDER_STATE))
      check('源码模式：整篇都是源码，标记看得见',
        inSource.sourceVisible === true && (inSource.sourceText ?? '').includes('**加粗**'),
        `可见=${inSource.sourceVisible} 里面有 **加粗**=${(inSource.sourceText ?? '').includes('**加粗**')}`)
      await evaluate(renderer, `(() => { document.getElementById('source-toggle-btn').click(); return true })()`)
      await sleep(600)
      const back = JSON.parse(await evaluate(renderer, RENDER_STATE))
      // 上面那一下 ⌘Z 已经把打进去的字撤掉了，所以这里比的是 clean.text，不是 clean.text + 1。
      check('切回渲染模式：还是干净的，正文没被改动',
        back.markers === 0 && back.sourceVisible === false && back.text === clean.text,
        `marker=${back.markers} 源码可见=${back.sourceVisible} 正文长度=${back.text}`)

      // ⌘+ / ⌘- 调的是正文字号，界面（顶栏）不许跟着变：整页缩放会让顶栏变高，而 macOS 的
      // 红绿灯是系统画的、尺寸不跟着变，于是放大之后就不居中了（2026-10-06 报的）。
      const GEOMETRY = `(() => {
        const content = document.querySelector('#editor .cm-content')
        const titlebar = document.getElementById('titlebar')
        const panel = document.getElementById('file-list')
        return JSON.stringify({
          contentFont: content ? parseFloat(getComputedStyle(content).fontSize) : null,
          contentFamily: content ? getComputedStyle(content).fontFamily : null,
          titlebarHeight: titlebar ? Math.round(titlebar.getBoundingClientRect().height * 100) / 100 : null,
          fileFont: panel ? parseFloat(getComputedStyle(panel).fontSize) : null,
        })
      })()`
      await clickLine(renderer, '加粗')
      await sleep(200)
      const beforeZoom = JSON.parse(await evaluate(renderer, GEOMETRY))
      await pressKey(renderer, '+', 'Equal', 187, 4 | 8)
      await sleep(500)
      const afterZoom = JSON.parse(await evaluate(renderer, GEOMETRY))
      // 主题自己的字体一个字符都不许变（2026-10-06 报「主题的字体改丢了」）。
      check('⌘+ 只放大正文字号，界面不动',
        afterZoom.contentFont === beforeZoom.contentFont + 1 &&
        afterZoom.titlebarHeight === beforeZoom.titlebarHeight,
        `正文字号 ${beforeZoom.contentFont} → ${afterZoom.contentFont}，顶栏高度 ${beforeZoom.titlebarHeight} → ${afterZoom.titlebarHeight}`)
      check('⌘+ 不动主题的字体族',
        afterZoom.contentFamily === beforeZoom.contentFamily,
        `字体族 ${JSON.stringify(beforeZoom.contentFamily)} → ${JSON.stringify(afterZoom.contentFamily)}`)
      await pressKey(renderer, '0', 'Digit0', 48, 4)
      await sleep(500)
      const afterReset = JSON.parse(await evaluate(renderer, GEOMETRY))
      check('⌘0 把正文字号恢复成默认',
        afterReset.contentFont === beforeZoom.contentFont && afterReset.contentFamily === beforeZoom.contentFamily,
        `字号 ${afterZoom.contentFont} → ${afterReset.contentFont}（默认 ${beforeZoom.contentFont}），字体族 ${JSON.stringify(afterReset.contentFamily)}`)

      await checkListTableExport(renderer)
      await checkSelectionVisibility(renderer)
      await checkTyping()
      fullChecksComplete = true
    } finally {
      stopVerifyApp(udd)
      await sleep(300)
      try {
        if (fullChecksComplete) {
          await checkCheatsheet()
          reportChecks()
        }
      } finally {
        rmSync(WORK, { recursive: true, force: true })
      }
    }
  })()
}

main().catch((error) => {
  console.error(`✗ ${error.message}`)
  process.exitCode = 1
})
