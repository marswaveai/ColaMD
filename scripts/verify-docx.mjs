#!/usr/bin/env node
// Word 导出的验收：把产物解包，量 XML 结构。
//
// 为什么需要它：#202 报的三个毛病（字体写死 Menlo 导致 Windows 上代码块变符号乱码、
// 多行代码没有真换行、代码段落继承两端对齐把键值顶到两边）都是 **Windows 才能看见** 的，
// 在 mac 上导出一次看起来完全正常。所以判据只能落到 document.xml 上：
// 字体槽位里有平台等宽字体和中文回退、每行代码之间有一个 <w:br/>、代码段落显式左对齐。
//
// 用法: npm run verify:docx
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { verifyWorkdir } from './verify-workdir.mjs'

const APP = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')
const { dir: WORK } = verifyWorkdir('docx')

let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) {
    passed += 1
    console.log(`✓ ${name}`)
  } else {
    failed += 1
    console.log(`✗ ${name} ${detail}`)
  }
}

// 主进程模块 import 了 electron（nativeImage）。这个脚本在纯 node 里跑，给一个桩：
// 记录交给原生图片加载器的路径，以便在 Node 验证文件地址。
const stub = join(WORK, 'electron-stub.cjs')
writeFileSync(stub, `module.exports = { nativeImage: {
  createFromDataURL: (url) => ({ isEmpty: () => false, getSize: () => ({ width: 40, height: 16 }),
    toPNG: () => Buffer.from(url.split(',')[1], 'base64') }),
  createFromPath: (path) => { (globalThis.docxImagePaths ??= []).push(path); return { isEmpty: () => true } },
} }
`)
const bundle = join(WORK, 'docx-export.cjs')
const entry = join(WORK, 'verify-entry.ts')
writeFileSync(entry, [
  'export { markdownToDocx } from ' + JSON.stringify(join(APP, 'src/main/docx-export.ts')),
  'export { resolveImageUrl } from ' + JSON.stringify(join(APP, 'src/shared/resolve-image-url.ts')),
  'export { parseLinkDestination } from ' + JSON.stringify(join(APP, 'src/shared/link-destination.ts')),
].join('\n'))
execFileSync('npx', ['esbuild', entry, '--bundle', '--platform=node',
  '--format=cjs', `--alias:electron=${stub}`, `--outfile=${bundle}`, '--log-level=error'], { cwd: APP })

const CODE = ['{', '  "key": "值",', '', '  "nested": {', '    "a": 1', '  }', '}'].join('\n')
const fixture = [
  '# 导出验证',
  '',
  '正文里有 `行内代码` 和中文。',
  '',
  '```json',
  CODE,
  '```',
  '',
  '> 引用第一段',
  '>',
  '> 引用第二段',
  '',
].join('\n')

const require_ = createRequire(import.meta.url)
const { markdownToDocx, resolveImageUrl, parseLinkDestination } = require_(bundle)

for (const [raw, expected] of [
  ['<https://a.test/x(a)>', 'https://a.test/x(a)'],
  [String.raw`https://a.test/x\(a\)?p=1&amp;q=&#x32;`, 'https://a.test/x(a)?p=1&q=2'],
  [String.raw`https://a.test/?q=\&amp;&amp;lt;&copy;`, 'https://a.test/?q=&amp;&lt;©'],
  [String.raw`https://a.test/\<literal\>`, 'https://a.test/<literal>'],
]) check(`链接目标按 CommonMark 解码 ${raw}`, parseLinkDestination(raw) === expected)

const imageBase = 'file:///notes/source.md'
for (const [raw, url, localPath, windows] of [
  ['pics/cat.png', 'file:///notes/pics/cat.png', '/notes/pics/cat.png', false],
  ['pics/a%23b%26c.png', 'file:///notes/pics/a%23b%26c.png', '/notes/pics/a#b&c.png', false],
  ['/pics/a#b.png', 'file:///pics/a%23b.png', '/pics/a#b.png', false],
  ['/pics/a?b.png', 'file:///pics/a%3Fb.png', '/pics/a?b.png', false],
  ['/pics/a%20b.svg#icon', 'file:///pics/a%20b.svg#icon', '/pics/a b.svg', false],
  ['/pics/a%20b.svg?size=1', 'file:///pics/a%20b.svg?size=1', '/pics/a b.svg', false],
  ['/pics/a%XX#icon', 'file:///pics/a%25XX%23icon', '/pics/a%XX#icon', false],
  ['/pics/100%.png', 'file:///pics/100%25.png', '/pics/100%.png', false],
  ['/pics/a%23b%3Fc%25.png', 'file:///pics/a%23b%3Fc%25.png', '/pics/a#b?c%.png', false],
  ['file:///pics/a%23b.png?size=1#anchor', 'file:///pics/a%23b.png?size=1#anchor', '/pics/a#b.png', false],
  ['/pics/cat.png', 'file:///pics/cat.png', '/pics/cat.png', false],
  ['D:/pics/cat.png', 'file:///D:/pics/cat.png', String.raw`D:\pics\cat.png`, true],
  [String.raw`D:\pics\cat.png`, 'file:///D:/pics/cat.png', String.raw`D:\pics\cat.png`, true],
  ['file:///D:/pics/cat.png', 'file:///D:/pics/cat.png', String.raw`D:\pics\cat.png`, true],
  ['//server/share/cat.png', 'file://server/share/cat.png', String.raw`\\server\share\cat.png`, true],
  [String.raw`\\server\share\cat.png`, 'file://server/share/cat.png', String.raw`\\server\share\cat.png`, true],
]) {
  const resolved = resolveImageUrl(raw, imageBase)
  check(`解析图片目标 ${raw}`, resolved === url && fileURLToPath(resolved, { windows }) === localPath)
}

check('无文档网址时保留网页根路径，并补齐旧绝对路径的转义',
  resolveImageUrl('/images/logo.png', null) === '/images/logo.png'
  && resolveImageUrl('/pics/a#b%.png', null) === '/pics/a%23b%25.png')

globalThis.docxImagePaths = []
await markdownToDocx({
  content: ['pics/cat.png', 'pics/a%23b%26c.png', 'D:/pics/cat.png', String.raw`D:\pics\cat.png`,
    'file:///D:/pics/cat.png', '//server/share/cat.png', String.raw`\\\\server\share\cat.png`]
    .map(url => `![图](${url})`).join('\n\n'),
  sourcePath: join(WORK, 'source.md'),
})
const drivePath = fileURLToPath('file:///D:/pics/cat.png')
const uncPaths = process.platform === 'win32' ? Array(2).fill(fileURLToPath('file://server/share/cat.png')) : []
check('Word 将图片网址还原成原生加载器使用的路径', JSON.stringify(globalThis.docxImagePaths) === JSON.stringify([
  join(WORK, 'pics', 'cat.png'), join(WORK, 'pics', 'a#b&c.png'), ...Array(3).fill(drivePath), ...uncPaths,
]), JSON.stringify(globalThis.docxImagePaths))
// 实际文件：Word 的加载路径要与文档渲染 URL 指向同一个文件。
const fileNames = ['a#b.png', '100%.png', 'a#b%.png']
if (process.platform !== 'win32') fileNames.push('a?b.png')
const legacyPaths = fileNames.map(name => join(WORK, name))
const sourceFile = join(WORK, 'source.md')
for (const path of legacyPaths) writeFileSync(path, '')
for (const sourcePath of [sourceFile, null]) {
  globalThis.docxImagePaths = []
  await markdownToDocx({
    content: legacyPaths.map(path => `![图](<${path}>)`).join('\n\n'),
    sourcePath,
  })
  check(`Word 保留原生绝对路径中的 # ? %（${sourcePath ? '已保存' : '未保存'}文档）`,
    JSON.stringify(globalThis.docxImagePaths) === JSON.stringify(legacyPaths), JSON.stringify(globalThis.docxImagePaths))
}
const docxPath = join(WORK, 'out.docx')
writeFileSync(docxPath, await markdownToDocx({ content: fixture, sourcePath: null }))

let xml = ''
try {
  xml = execFileSync('unzip', ['-p', docxPath, 'word/document.xml']).toString('utf8')
} catch {
  console.log('✗ 解不开 docx（缺 unzip？）')
  process.exitCode = 1
  rmSync(WORK, { recursive: true, force: true })
  process.exit()
}

// 1. 字体：代码不能写死 macOS 字体，四个槽位里要有平台等宽字体 + 中文回退
const fontSlots = [...xml.matchAll(/<w:rFonts ([^/>]*)\/>/g)].map((m) => m[1])
const codeSlots = fontSlots.filter((slot) => /(Menlo|Consolas|DejaVu Sans Mono)/.test(slot))
check('代码字体不是写死的 Menlo', codeSlots.length > 0 && codeSlots.every((slot) => /w:eastAsia="/.test(slot)),
  `代码 run 的字体槽位=${JSON.stringify(codeSlots.slice(0, 2))}`)
check('代码字体按平台选（macOS 是 Menlo）', codeSlots.every((slot) => process.platform !== 'darwin' || /w:ascii="Menlo"/.test(slot)))

// 2. 换行：每行代码之间要有一个 <w:br/>，不能只有一个塞着 \n 的 <w:t>
const breaks = (xml.match(/<w:br\/>/g) ?? []).length
const codeLines = CODE.split('\n').length
check('代码块每行之间是 <w:br/>，不是自动折行', breaks === codeLines - 1,
  `<w:br/> ${breaks} 个，期望 ${codeLines - 1}`)
check('代码里没有塞进 <w:t> 的换行符', !/<w:t[^>]*>[^<]*\n[^<]*<\/w:t>/.test(xml))

// 3. 对齐与拼写检查：代码段落显式左对齐，变量名不带红波浪线
check('代码段落显式左对齐', /w:jc w:val="left"/.test(xml))
check('代码 run 关掉拼写检查', (xml.match(/<w:noProof\/>/g) ?? []).length >= codeLines)
check('代码里的空格保留（xml:space）', /<w:t xml:space="preserve">\s{2}&quot;key&quot;/.test(xml))

// 4. 内容不丢
check('中文注释保留', xml.includes('值'))
const paragraphs = (value) => value.match(/<w:p(?: [^>]*)?>[\s\S]*?<\/w:p>/g) ?? []
check('引用两段各占一个 Word 段落',
  paragraphs(xml).some(p => p.includes('引用第一段') && !p.includes('引用第二段')) &&
  paragraphs(xml).some(p => p.includes('引用第二段') && !p.includes('引用第一段')))

const quotedSource = [
  '> 外层前文', '>', '> > 内层前文', '> >', '> > ```', '> > 代码第一行', '> > 代码第二行',
  '> > ```', '> >', '> > - 引用列表项', '> >', '> > | 引用表头 |', '> > | --- |',
  '> > | 引用表格数据 |', '>', '> 外层后文',
].join('\n')
const quotedPath = join(WORK, 'quoted.docx')
writeFileSync(quotedPath, await markdownToDocx({ content: quotedSource, sourcePath: null }))
const quotedXml = execFileSync('unzip', ['-p', quotedPath, 'word/document.xml']).toString('utf8')
const quotedText = ['外层前文', '内层前文', '代码第一行', '代码第二行', '引用列表项', '引用表头', '引用表格数据', '外层后文']
check('引用里的子引用、代码、列表与表格全部按顺序输出',
  quotedText.every((text, i) => quotedXml.indexOf(text) >= 0 && (i === 0 || quotedXml.indexOf(text) > quotedXml.indexOf(quotedText[i - 1]))))
check('嵌套引用的正文保留更深的缩进',
  paragraphs(quotedXml).some(p => p.includes('外层前文') && p.includes('w:left="720"')) &&
  paragraphs(quotedXml).some(p => p.includes('内层前文') && p.includes('w:left="1440"')))
const tableSize = (tag) => Number(quotedXml.match(new RegExp(`<w:${tag} w:type="dxa" w:w="(\\d+)"`))?.[1])
const pageWidth = Number(quotedXml.match(/<w:pgSz w:w="(\d+)"/)?.[1])
const marginTag = quotedXml.match(/<w:pgMar [^>]+>/)?.[0] ?? ''
const marginWidth = [...marginTag.matchAll(/ w:(?:left|right)="(\d+)"/g)]
  .reduce((width, margin) => width + Number(margin[1]), 0)
check('引用表格缩进后右框仍在正文列内',
  tableSize('tblInd') === 1440 && tableSize('tblW') + tableSize('tblInd') === pageWidth - marginWidth)
check('标题保留', xml.includes('导出验证'))

const quotePrefix = '> '.repeat(21)
const deepQuotePath = join(WORK, 'deep-quote.docx')
const deepQuoteSource = [
  'DEEP_START', '', quotePrefix + 'DEEP_QUOTED_TEXT', quotePrefix.trimEnd(),
  quotePrefix + '- DEEP_LIST_TEXT', quotePrefix.trimEnd(),
  quotePrefix + '![DEEP_IMAGE_ALT](percent%.png)', '', 'DEEP_END',
].join('\n')
writeFileSync(deepQuotePath, await markdownToDocx({ content: deepQuoteSource, sourcePath: join(WORK, 'source.md') }))
const deepQuoteXml = execFileSync('unzip', ['-p', deepQuotePath, 'word/document.xml']).toString('utf8')
const deepBlocks = paragraphs(deepQuoteXml).filter(p => /DEEP_(QUOTED|LIST)_TEXT/.test(p))
check('深引用及内部列表保留至少半栏可用宽度', deepBlocks.length === 2 && deepBlocks.every(p => {
  const left = Number(p.match(/<w:ind w:left="(\d+)"/)?.[1])
  return left > 1440 && left <= (pageWidth - marginWidth) / 2
}))
check('畸形相对图片路径保留替代文字，文档仍完整',
  ['DEEP_START', '[DEEP_IMAGE_ALT]', 'DEEP_END'].every(text => deepQuoteXml.includes(text)))

for (const tabs of ['', '\t\t\t']) {
  const path = join(WORK, 'empty-child.docx')
  writeFileSync(path, await markdownToDocx({ content: `\n1. 测试\n   1. ${tabs}`, sourcePath: null }))
  const items = paragraphs(execFileSync('unzip', ['-p', path, 'word/document.xml']).toString('utf8'))
  check(`父项和空子项分别输出为两段（${tabs.length} 个制表符）`,
    items.length === 2 && items[0].includes('w:left="360"') && items[0].includes('>测试</w:t>') &&
    items[1].includes('w:left="720"') && items[1].includes('>1. </w:t>'))
}

// 5. 列表项以表格或代码开头时，后面的段落不能被提到它们前面
const listFixture = [
  '- | 表头甲 | 表头乙 |',
  '  |---|---|',
  '  | 格一 | 格二 |',
  '',
  '  表格后的段落',
  '- ```',
  '  代码行',
  '  ```',
  '',
  '  代码后的段落',
  '- 普通项文字',
  '',
].join('\n')
const listPath = join(WORK, 'list.docx')
writeFileSync(listPath, await markdownToDocx({ content: listFixture, sourcePath: null }))
const listXml = execFileSync('unzip', ['-p', listPath, 'word/document.xml']).toString('utf8')
const at = (text) => listXml.indexOf(text)
check('列表项里表格在后续段落之前', at('表头甲') >= 0 && at('表头甲') < at('表格后的段落'), `表格 ${at('表头甲')} 段落 ${at('表格后的段落')}`)
check('列表项里代码在后续段落之前', at('代码行') >= 0 && at('代码行') < at('代码后的段落'), `代码 ${at('代码行')} 段落 ${at('代码后的段落')}`)
check('以段落开头的项仍和符号同一行', /• <\/w:t>(?:(?!<\/w:p>).)*普通项文字/s.test(listXml))
check('列表内代码、表格与续段保留所属列表层级',
  paragraphs(listXml).filter(p => /代码行|代码后的段落|表格后的段落/.test(p)).every(p => p.includes('w:left="360"')) &&
  /<w:tblInd w:type="dxa" w:w="360"/.test(listXml))

const diagram = 'graph TD\nA --> B'
const diagramPath = join(WORK, 'diagram.docx')
const diagramSource = [
  '紧贴图前正文', '```mermaid', ...diagram.split('\n'), '```', '紧贴图后正文', '',
  '图前正文', '> > ```mermaid', ...diagram.split('\n').map(line => `> > ${line}`), '> > ```',
  '图后正文', '', '- ```mermaid', ...diagram.split('\n').map(line => `  ${line}`), '  ```',
  '', '```mermaid', 'FAILED_DIAGRAM', '```', '文末',
].join('\n')
const png = 'iVBORw0KGgoAAAANSUhEUgAAACgAAAAQCAIAAAD98h51AAAAKElEQVR4nGNQSPrPMApGwYgV43DROFw0DheNw0XjcNE4XDQOFw1iCwBp5PM5wdr0PgAAAABJRU5ErkJggg=='
writeFileSync(diagramPath, await markdownToDocx({
  content: diagramSource, sourcePath: null, images: { [diagram]: `data:image/png;base64,${png}` },
}))
const diagramXml = execFileSync('unzip', ['-p', diagramPath, 'word/document.xml']).toString('utf8')
const diagramParagraphs = paragraphs(diagramXml)
const imageParagraphs = diagramParagraphs.filter(p => p.includes('<w:drawing>'))
check('用图表替换围栏块，保留相邻正文和引用与列表层级', imageParagraphs.length === 3 &&
  imageParagraphs[1].includes('w:left="1440"') && imageParagraphs[2].includes('w:left="360"') &&
  diagramParagraphs[0]?.includes('紧贴图前正文') && diagramParagraphs[2]?.includes('紧贴图后正文') &&
  diagramParagraphs[3]?.includes('图前正文') && diagramParagraphs[5]?.includes('图后正文'))
check('没有图表的代码围栏和后续正文保留',
  diagramParagraphs.at(-2)?.includes('FAILED_DIAGRAM') && diagramParagraphs.at(-1)?.includes('文末'))


// 正文里的制表符是 Word 的制表位；代码里的制表符按 2 列展开，和两个空格对齐。
const tabPath = join(WORK, 'tabs.docx')
writeFileSync(tabPath, await markdownToDocx({
  content: '​\t行首制表\n\n正文\t中间\n\n- 项\t内\n\n```\n\tT1\n  T2\na\tT3\n```\n', sourcePath: null,
}))
const tabXml = execFileSync('unzip', ['-p', tabPath, 'word/document.xml']).toString('utf8')
const tabParagraphs = paragraphs(tabXml)
const paragraphOf = text => tabParagraphs.find(p => p.includes(text)) ?? ''
check('正文行首制表符是制表位，零宽保护字符不进文档',
  /<w:tab\/>(?:(?!<\/w:r>).)*行首制表/s.test(paragraphOf('行首制表')) && !tabXml.includes('​'), paragraphOf('行首制表'))
check('正文和列表里的制表符是制表位', /正文<\/w:t><w:tab\/><w:t[^>]*>中间/.test(paragraphOf('中间')) &&
  /项<\/w:t><w:tab\/><w:t[^>]*>内/.test(paragraphOf('内')), paragraphOf('中间') + paragraphOf('内'))
check('代码里的制表符按 2 列展开成空格', !/\t/.test(paragraphOf('T1')) &&
  ['>  T1<', '>  T2<', '>a T3<'].every(text => paragraphOf('T1').includes(text)), paragraphOf('T1'))

// 6. 表头：首行标为 Word 标题行（跨页重复）并加粗，数据行不加粗
const tablePath = join(WORK, 'table.docx')
writeFileSync(tablePath, await markdownToDocx({ content: '| 表头甲 | `代码头` | ![图标](x.png) |\n|---|---|---|\n| 格一 | 格二 | 格三 |\n', sourcePath: null }))
const tableXml = execFileSync('unzip', ['-p', tablePath, 'word/document.xml']).toString('utf8')
const rows = tableXml.match(/<w:tr>(?:(?!<\/w:tr>).)*<\/w:tr>/gs) ?? []
const [headerRow = '', dataRow = ''] = rows
// 每段文字所在的 run 是否加粗：表头里普通字、行内代码、图片替代文字都要加粗。
const runOf = (row, text) => new RegExp(`<w:r>(?:(?!</w:r>).)*${text}(?:(?!</w:r>).)*</w:r>`, 's').exec(row)?.[0] ?? ''
check('表格导出两行', rows.length === 2 && dataRow.includes('格一'), String(rows.length))
check('表头行跨页重复', /<w:tblHeader\/>/.test(headerRow) && headerRow.includes('表头甲'), headerRow.slice(0, 200))
check('表头文字、代码、图片替代文字都加粗', ['表头甲', '代码头', '\\[图标\\]'].every(text => /<w:b\/>/.test(runOf(headerRow, text))), headerRow.slice(0, 400))
check('数据行不加粗也不重复', !/<w:b\/>/.test(dataRow) && !/<w:tblHeader\/>/.test(dataRow))
mkdirSync(WORK, { recursive: true })
rmSync(WORK, { recursive: true, force: true })
console.log(`\n${passed} passed / ${failed} failed`)
if (failed > 0) process.exitCode = 1
