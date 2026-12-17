#!/usr/bin/env node
// PDF 导出的真机验证：驱动真实的导出通道，检查纸上是不是**整篇**。
//
// 为什么需要它：编辑器只为视口内的行建 DOM（长文档在屏幕上只有十几行是真的元素），
// 而 PDF 打印的就是这个窗口。少了「导出前把整篇渲染出来」这一步，长文档导出的只有
// 当前视口那一屏；页数、逐行唯一标记与最后一页正文一起验，避免漏尾或空末页。
//
// 用法: npm run verify:export-pdf（先 npm run build）
// 窗口放在屏幕外，测试不占用屏幕。
import { spawn, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, openSync, closeSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'

import { assertBuildFresh } from './build-freshness.mjs'
import { stopVerifyApp, verifyWorkdir, waitForDebugPort } from './verify-workdir.mjs'

const APP = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')
assertBuildFresh()
const { dir: WORK, udd } = verifyWorkdir('export-pdf')
const EVIDENCE = mkdtempSync(join(tmpdir(), 'colamd-pdf-export-evidence-'))
const TAIL = 'COLAMD_UNIQUE_DOCUMENT_END_20261025'
for (const tool of ['pdfinfo', 'pdftotext', 'pdftoppm']) execFileSync(tool, ['-v'], { stdio: 'pipe' })

/** 三百行正文：屏幕上一屏只装得下二十来行，所以「只有视口」和「整篇」的页数差得很远。 */
const ROWS = 300
const SLIDES = 400
const slideTitle = index => 'SLIDE' + String(index).padStart(4, '0')
const slideFixture = () => Array.from({ length: SLIDES }, (_, i) =>
  '# ' + slideTitle(i) + '\n\n' + 'paragraph **bold** here\n'.repeat(5)).join('\n---\n\n')
/** 一屏内容最多两页；整篇 300 行按 A4 排下来不会少于这个数。 */
const MIN_PAGES = 5
// Chromium 的 A4 纸张会量化到内部单位，不能拿理想的 297mm 当作精确像素边界。
// 从同一真实打印通道产生的 PDF MediaBox 计算可用高度，再验相邻的整数 CSS 像素。
let printableHeight

function fixture() {
  const lines = ['# 导出验证', '']
  for (let i = 1; i <= ROWS; i++) {
    lines.push(`COLAMD_ROW_${String(i).padStart(4, '0')} 第 ${i} 行：这一段用来把文档撑长，检查导出的 PDF 里是不是整篇都在。`)
    lines.push('')
  }
  lines.push(TAIL)
  return lines.join('\n')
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
    ws.addEventListener('close', () => {
      for (const { rej } of pending.values()) rej(new Error(`调试连接已关闭：${url}`))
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
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails).slice(0, 400))
    return result.result?.value
  })
}

// 页数与每页正文分别取证，不能用 PDF 对象计数代替内容完整性。
function inspectPDF(file, testCase) {
  const info = execFileSync('pdfinfo', [file], { encoding: 'utf8' })
  const count = Number(info.match(/^Pages:\s+(\d+)/m)?.[1])
  if (!(count > 0)) throw new Error('pdfinfo 没有返回有效页数')
  const paperHeight = Number(info.match(/^Page size:\s+[\d.]+ x ([\d.]+) pts/m)?.[1])
  if (!(paperHeight > 0)) throw new Error('pdfinfo 没有返回有效纸张高度')
  printableHeight = Math.floor(paperHeight * 96 / 72 - 40 * 96 / 25.4)
  const text = execFileSync('pdftotext', ['-layout', file, '-'], { encoding: 'utf8' })
  const pages = text.split('\f')
  if (pages.at(-1)?.trim() === '') pages.pop() // Poppler 最后一个分页符后的空字段不是一页
  const analysis = { count, info, pages, bytes: readFileSync(file).length, testCase }
  writeFileSync(`${file}.analysis.json`, JSON.stringify(analysis, null, 2))
  execFileSync('pdftoppm', ['-f', String(count), '-l', String(count), '-scale-to', '1200', '-png', '-singlefile', file, `${file}-last`])
  const problems = []
  if (pages.length !== count) problems.push(`文本页数 ${pages.length} 与 pdfinfo ${count} 不同`)
  pages.forEach((page, index) => { if (!page.trim()) problems.push(`第 ${index + 1} 页无正文`) })
  if (testCase.name === 'slides') {
    if (count !== SLIDES) problems.push(`幻灯片应为 ${SLIDES} 页，实际 ${count} 页`)
    pages.forEach((page, index) => {
      if (!page.includes(slideTitle(index)) || page.match(/SLIDE\d{4}/g)?.length !== 1 ||
          page.match(/paragraph/g)?.length !== 5) problems.push(`第 ${index + 1} 张幻灯片内容错位`)
    })
  } else if (testCase.name === 'long') {
    if (count < MIN_PAGES) problems.push(`长文只有 ${count} 页`)
    if (text.split(TAIL).length - 1 !== 1 || !pages.at(-1)?.includes(TAIL)) problems.push('唯一尾标记必须恰好出现一次且在最后一页')
    for (let row = 1; row <= ROWS; row++) {
      const marker = `COLAMD_ROW_${String(row).padStart(4, '0')}`
      if (text.split(marker).length - 1 !== 1) problems.push(`${marker} 缺失或重复`)
    }
  } else if (testCase.words) {
    if (count !== 1) problems.push(`应为一页，实际 ${count} 页`)
    for (const word of testCase.words) {
      if (!text.split(/\s+/).includes(word)) problems.push(`缺少 ${word}`)
    }
    if (testCase.absentText && text.includes(testCase.absentText)) problems.push(`输出了 ${testCase.absentText}`)
  } else if (testCase.slideSource) {
    if (count !== 2) problems.push(`两幕应为两页，实际 ${count} 页`)
    if (!pages[0]?.includes('FIRST_SLIDE') || !pages[1]?.includes('SECOND_SLIDE') || pages[0]?.includes('SECOND_SLIDE')) {
      problems.push('分隔线两侧的正文没有落在各自的纸页')
    }
    if (!info.includes('960 x 540 pts')) problems.push('纸张不是 16:9')
  } else {
    if (count !== testCase.expectedPages) problems.push(`边界夹具应为 ${testCase.expectedPages} 页，实际 ${count} 页`)
    if (text.split('BOUNDARY_END').length - 1 !== 1 || !pages.at(-1)?.includes('BOUNDARY_END')) problems.push('边界尾标记缺失、重复或不在最后一页')
  }
  if (problems.length) throw new Error(problems.join('；'))
  console.log(`✓ ${testCase.name}：${count} 页，每页有正文，尾页证据已保存`)
}

async function until(client, expression) {
  for (let i = 0; i < 100; i++) {
    const result = await evaluate(client, expression)
    if (result) return result
    await sleep(100)
  }
  throw new Error(`等待条件超时：${expression}`)
}

async function verifyIncompleteLayout(renderer, main, out) {
  await evaluate(renderer, `(() => {
    const view = document.querySelector('#editor .cm-content').cmTile.root.view
    const viewport = Object.getOwnPropertyDescriptor(view, 'viewport')
    Object.defineProperty(view, 'viewport', { configurable: true, get: () => ({ from: 0, to: 0 }) })
    window.__restoreViewport = () => viewport
      ? Object.defineProperty(view, 'viewport', viewport)
      : Reflect.deleteProperty(view, 'viewport')
  })()`)
  try {
    if (await evaluate(renderer, 'window.electronAPI.exportPDF()') || existsSync(out)) {
      throw new Error('排版超时仍然写出了 PDF')
    }
    if (!await evaluate(main, 'globalThis.__exportError?.type === "error"')) throw new Error('排版超时没有报告错误')
    if (await evaluate(renderer, 'document.body.matches(".paper, .exporting")')) throw new Error('排版超时没有还原窗口')
  } finally {
    await evaluate(renderer, 'window.__restoreViewport()')
  }
  console.log('✓ 排版超时：报告错误并恢复窗口，未写文件')
}

async function runConcurrentCase(renderer, main, out, content) {
  const sourceRestored = `(() => {
    const input = document.getElementById('source-editor')
    return input.classList.contains('visible') && input.value === ${JSON.stringify(content)}
      && input.selectionStart === 2 && input.selectionEnd === 8 && input.selectionDirection === 'backward'
      && !document.body.matches('.paper, .exporting, .slides-printing')
  })()`
  await evaluate(renderer, `(() => {
    document.getElementById('source-toggle-btn').click()
    document.getElementById('source-editor').setSelectionRange(2, 8, 'backward')
  })()`)
  await evaluate(main, `(() => {
    const win = require('electron').BrowserWindow.getAllWindows()[0]
    const wc = win.webContents
    wc.setBackgroundThrottling(false)
    const print = wc.printToPDF.bind(wc)
    wc.printToPDF = async (options) => {
      await new Promise(resolve => globalThis.__releasePrint = resolve)
      globalThis.__releasePrint = null
      return print(options)
    }
  })()`)

  const launch = () => evaluate(renderer, `(() => {
    window.__pdfCompleted = null
    window.electronAPI.exportPDF().then(ok => window.__pdfCompleted = { ok })
  })()`)
  await launch()
  await until(main, '!!globalThis.__releasePrint')
  if (await evaluate(renderer, 'window.electronAPI.exportPDF(true)')) throw new Error('同窗口重复导出没有拒绝')
  await evaluate(main, 'globalThis.__releasePrint()')
  if (!(await until(renderer, 'window.__pdfCompleted')).ok || !existsSync(out)) throw new Error('首个导出没有完成')
  if (!await evaluate(renderer, sourceRestored)) throw new Error('重复导出破坏了源码状态')
  if (!execFileSync('pdftotext', [out, '-'], { encoding: 'utf8' }).includes('CONCURRENT_SOURCE')) {
    throw new Error('首个导出缺少原标签正文')
  }

  // 第二次完整导出要能重新取得同一标签，并再次还原源码选区。
  await launch()
  await until(main, '!!globalThis.__releasePrint')
  await evaluate(main, 'globalThis.__releasePrint()')
  if (!(await until(renderer, 'window.__pdfCompleted')).ok || !await evaluate(renderer, sourceRestored)) {
    throw new Error('同一标签连续两次导出后未恢复源码状态')
  }
  const originalPDF = readFileSync(out)
  if (!execFileSync('pdftotext', [out, '-'], { encoding: 'utf8' }).includes('CONCURRENT_SOURCE')) {
    throw new Error('第二次导出缺少原标签正文')
  }

  await launch()
  await until(main, '!!globalThis.__releasePrint')
  await evaluate(main, `require('electron').BrowserWindow.getAllWindows()[0].webContents.send('menu-new-tab')`)
  await until(renderer, "document.querySelectorAll('.tab-entry').length === 2")
  await evaluate(renderer, `(() => {
    const view = document.querySelector('#editor .cm-content').cmTile.root.view
    view.dispatch({ changes: {from: 0, insert: '# OTHER_TAB'} })
  })()`)
  await evaluate(main, 'globalThis.__releasePrint()')
  if ((await until(renderer, 'window.__pdfCompleted')).ok || !originalPDF.equals(readFileSync(out))) {
    throw new Error('切换标签后旧导出覆盖了已有 PDF')
  }
  const restoredId = await evaluate(renderer, `(() => {
    const old = document.querySelector('.tab-entry:not(.active)')
    old.click()
    return old.dataset.tabId
  })()`)
  await until(renderer, `document.querySelector('.tab-entry.active')?.dataset.tabId === ${JSON.stringify(restoredId)}`)
  // Switching preserves the source document and mode; the tab contract restores
  // scroll only, while the immediate export cleanup above verifies selection.
  if (!await evaluate(renderer, `(() => {
    const input = document.getElementById('source-editor')
    return input.classList.contains('visible') && input.value === ${JSON.stringify(content)}
  })()`)) throw new Error('切换前的标签没有保留源码内容与模式')
  console.log('✓ 并发与标签切换：重叠导出被拒绝，其他标签未覆盖产物，源码状态保留')
}

async function runCase(testCase) {
  mkdirSync(WORK, { recursive: true })
  const source = join(EVIDENCE, `${testCase.name}.md`)
  const out = join(EVIDENCE, `${testCase.name}.pdf`)
  const content = testCase.source ?? testCase.slideSource ?? (testCase.name === 'slides' ? slideFixture() : fixture())
  writeFileSync(source, content, 'utf8')

  const log = openSync(join(EVIDENCE, `${testCase.name}-electron.log`), 'a')
  const profile = join(udd, testCase.name)
  const child = spawn('npx', ['electron', 'scripts/offscreen-window.cjs', source, `--user-data-dir=${profile}`,
    '--force-color-profile=srgb',
    '--remote-debugging-port=0', '--inspect=0'
  ], { cwd: APP, stdio: ['ignore', log, log], detached: true })
  closeSync(log)

  try {
    const [port, inspect] = await Promise.all([waitForDebugPort(profile, child), waitForDebugPort(profile, child, 'main')])
    const page = await waitTarget(port, (t) => t.type === 'page' && /index\.html/.test(t.url))
    const mainTarget = await waitTarget(inspect, (t) => t.type === 'node')
    const renderer = await connect(page.webSocketDebuggerUrl)
    await renderer.send('Emulation.setFocusEmulationEnabled', { enabled: true })
    const main = await connect(mainTarget.webSocketDebuggerUrl)

    // 测试不许占用屏幕：连上就藏好，并且别让导出流程把窗口叫回来
    await evaluate(main, `(() => {
      const { BrowserWindow, dialog } = require('electron')
      BrowserWindow.prototype.show = function () {}
      BrowserWindow.prototype.focus = function () {}
      BrowserWindow.getAllWindows().forEach((win) => { win.setPosition(-4000, -4000) })
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: ${JSON.stringify(out)} })
      globalThis.__exportError = null
      dialog.showMessageBox = async (win, options) => { globalThis.__exportError = options; return { response: 0 } }
      return true
    })()`)

    for (let i = 0; i < 80; i++) {
      if (String(await evaluate(renderer, 'document.title')).includes(testCase.name)) break
      await sleep(250)
    }
    // 表格、图表和段落分隔会折叠源码行，直接确认载入的文档及首屏。
    await until(renderer, `(() => {
      const root = document.querySelector('#editor .cm-content')
      return !!root?.querySelector('.cm-line') && root.cmTile.root.view.state.doc.toString() === ${JSON.stringify(content)}
    })()`)

    if (testCase.concurrent) {
      await verifyIncompleteLayout(renderer, main, out)
      await runConcurrentCase(renderer, main, out, content)
      renderer.close()
      main.close()
      return
    }

    let zoomedViewBox
    const viewBoxExpression = `document.querySelector('.cm-md-mermaid-surface:not(.cm-md-mermaid-export) svg')?.getAttribute('viewBox')`
    if (testCase.zoomed) {
      await evaluate(renderer, `(() => {
        const view = document.querySelector('#editor .cm-content').cmTile.root.view
        view.dispatch({ selection: { anchor: view.state.doc.length } })
      })()`)
      await until(renderer, `!!document.querySelector('.cm-md-mermaid .pele-zoom-in')`)
      zoomedViewBox = await evaluate(renderer, `(() => {
        const button = document.querySelector('.cm-md-mermaid .pele-zoom-in')
        const svg = document.querySelector('.cm-md-mermaid svg')
        for (let index = 0; index < 6; index++) button.click()
        const centered = svg.getAttribute('viewBox')
        svg.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
        const panned = svg.getAttribute('viewBox')
        if (centered === panned) throw new Error('缩放图表的测试未产生平移')
        return panned
      })()`)
      await verifyIncompleteLayout(renderer, main, out)
      if (await evaluate(renderer, viewBoxExpression) !== zoomedViewBox) throw new Error('排版超时破坏了图表视角')
    }

    if (testCase.themeCSS) {
      await evaluate(main, `require('electron').BrowserWindow.getAllWindows()[0].webContents.send('set-custom-css', ${JSON.stringify(testCase.themeCSS)})`)
      await evaluate(renderer, 'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
    }

    if (testCase.name !== 'long' && testCase.name !== 'slides' && !testCase.slideSource && !testCase.words) {
      await evaluate(main, `(() => {
        const { BrowserWindow } = require('electron')
        const wc = BrowserWindow.getAllWindows()[0].webContents
        const original = wc.printToPDF.bind(wc)
        wc.printToPDF = async (options) => {
          globalThis.__boundaryGeometry = await wc.executeJavaScript(${JSON.stringify(`(async () => {
            // 打印边界夹具只替换隔离窗口的 DOM 快照，不让 CodeMirror 的输入观察器
            // 把定高样本重新读成一行正文；长文用例仍走真实编辑器的完整渲染。
            const originalContent = document.querySelector('#editor .cm-content')
            const content = originalContent.cloneNode(false)
            originalContent.replaceWith(content)
            // A4 297mm，产品上下页边距各 20mm。保留原始 padding-only 样本的底部留白。
            const height = ${printableHeight} + ${testCase.delta}
            content.style.setProperty('padding-top', '0px', 'important')
            if (!${!!testCase.keepPadding}) content.style.setProperty('padding-bottom', '0px', 'important')
            // 尾标记必须在正常排版流里，才能像真实正文一样参与分页。
            // 绝对定位的 1px 字形会溢出页面却不触发分页，不能用它代表正文完整性。
            content.innerHTML = '<div style="margin:0;padding:0"><div style="height:' + (height - 20) + 'px;margin:0;padding:0">BOUNDARY_START</div><div style="height:20px;line-height:20px;font-size:16px;break-inside:avoid;margin:0;padding:0">BOUNDARY_END</div></div>' +
              (${!!testCase.trailingLines} ? '<div class="cm-line"><br></div><div class="cm-line"><br></div>' : '')
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
            return { requestedHeight: height, contentHeight: content.getBoundingClientRect().height, paddingBottom: getComputedStyle(content).paddingBottom, dpr: devicePixelRatio }
          })()`)} )
          return original(options)
        }
      })()`)
    }
    if (testCase.slideSource || testCase.name === 'slides') {
      if (testCase.slideSource) await evaluate(renderer, `(() => {
        document.getElementById('source-toggle-btn').click()
        document.getElementById('source-editor').setSelectionRange(2, 7, 'backward')
      })()`)
      await evaluate(main, `(() => {
        const { BrowserWindow, Menu } = require('electron')
        const win = BrowserWindow.getAllWindows()[0]
        const item = Menu.getApplicationMenu().items.flatMap(menu => menu.submenu?.items ?? [])
          .find(item => /Export Slides PDF|导出幻灯片 PDF/.test(item.label))
        if (!item) throw new Error('找不到幻灯片 PDF 菜单')
        item.click(item, win, {})
        return true
      })()`)
    } else {
      // 菜单调用的同一个 IPC API；等 Promise 完成，避免文件刚创建还没写完就读它。
      await evaluate(renderer, `(() => {
        window.__pdfResult = null
        window.electronAPI.exportPDF(${testCase.slides === true}).then(ok => { window.__pdfResult = { ok } }, error => { window.__pdfResult = { ok: false, error: String(error) } })
      })()`)
    }
    let completed
    for (let i = 0; i < 480; i++) {
      completed = testCase.slideSource || testCase.name === 'slides'
        ? existsSync(out) && !await evaluate(renderer, 'document.body.matches(".slides-printing, .paper")') && { ok: true }
        : await evaluate(renderer, 'window.__pdfResult')
      if (completed) break
      await sleep(250)
    }
    if (!completed?.ok || !existsSync(out)) throw new Error(`PDF 未完成：${JSON.stringify(completed)}`)
    if (testCase.slideSource && !await evaluate(renderer, `(() => {
      const source = document.getElementById('source-editor')
      return source.classList.contains('visible') && source.value === ${JSON.stringify(testCase.slideSource)}
        && source.selectionStart === 2 && source.selectionEnd === 7 && source.selectionDirection === 'backward'
    })()`)) throw new Error('导出幻灯片后没有恢复原来的源码模式和选区')

    if (testCase.zoomed && await evaluate(renderer, viewBoxExpression) !== zoomedViewBox) {
      throw new Error('导出后没有保留图表的缩放和平移')
    }

    const geometry = await evaluate(main, 'globalThis.__boundaryGeometry ?? null')
    writeFileSync(`${out}.geometry.json`, JSON.stringify(geometry, null, 2))
    renderer.close()
    main.close()
    inspectPDF(out, testCase)
  } finally {
    stopVerifyApp(profile)
    await sleep(300)
  }
}

const wideTableHeaders = Array.from({ length: 14 }, (_, index) => `H${String(index).padStart(2, '0')}`)
const wideTableCells = Array.from({ length: 14 }, (_, index) => `C${String(index).padStart(2, '0')}`)
const wideTable = [wideTableHeaders, wideTableHeaders.map(() => '---'), wideTableCells]
  .map(row => `| ${row.join(' | ')} |`).join('\n') + '\n\nWIDE_TABLE_END\n'
const activeMermaid = '```mermaid\ngraph TD\nA[DIAGRAM_FIRST] --> B[DIAGRAM_LAST]\n```\n\nDIAGRAM_END\n'

const diagramLabels = Array.from({ length: 15 }, (_, index) => `GRAPH_${String(index).padStart(2, '0')}`)
const zoomedMermaid = '```mermaid\ngraph LR\n' + diagramLabels.map((text, index) => `G${index}[${text}]`).join(' --> ') +
  '\n```\n\nDIAGRAM_END\n'

console.log(`证据目录 ${EVIDENCE}`)
let failures = 0
for (const testCase of [
  { name: 'long' },
  { name: 'slides' },
  { name: 'wide-table', source: wideTable, words: [...wideTableHeaders, ...wideTableCells, 'WIDE_TABLE_END'] },
  { name: 'wide-table-slides', source: wideTable, slides: true, words: [...wideTableHeaders, ...wideTableCells, 'WIDE_TABLE_END'] },
  { name: 'active-mermaid', source: activeMermaid, words: ['DIAGRAM_FIRST', 'DIAGRAM_LAST', 'DIAGRAM_END'], absentText: 'graph TD' },
  { name: 'zoomed-mermaid', source: zoomedMermaid, words: [...diagramLabels, 'DIAGRAM_END'], zoomed: true },
  { name: 'boundary-before', delta: -1, expectedPages: 1 },
  { name: 'boundary-exact', delta: 0, expectedPages: 1 },
  { name: 'trailing-editor-lines', delta: -1, trailingLines: true, expectedPages: 1 },
  // 让真实文字行落到下一页。只多 1px 的行盒尾隙是空白，并非正文越界；
  // 图像的精确 ±1px 切片边界另由 verify-image-export-contract 覆盖。
  { name: 'boundary-after', delta: 40, expectedPages: 2 },
  { name: 'padding-only', delta: -20, keepPadding: true, expectedPages: 1 },
  ...['#editor', '#editor .cm-content'].flatMap(selector => ['padding-bottom', 'margin-bottom'].map(property => ({
    name: `custom-${selector === '#editor' ? 'editor' : 'content'}-${property}`,
    delta: -20, keepPadding: true, expectedPages: 1,
    themeCSS: `body.theme-custom ${selector} { ${property}: 200px !important; }`
  }))),
  { name: 'slides-boundary', slideSource: '# FIRST_SLIDE\n\nFirst body\n\n---\n\n# SECOND_SLIDE\n\nSecond body\n\n---\n\n\n' },
  { name: 'concurrent-source', concurrent: true, source: '# CONCURRENT_SOURCE\n\nFirst body\n\nSecond body\n' },
]) {
  try { await runCase(testCase) }
  catch (error) {
    failures++
    writeFileSync(join(EVIDENCE, `${testCase.name}-error.txt`), error.stack ?? String(error))
    console.error(`✗ ${testCase.name} ${error.message}`)
  }
}
process.exitCode = failures ? 1 : 0
