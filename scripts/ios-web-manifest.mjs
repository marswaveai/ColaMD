import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const output = join(root, 'mobile/ios/ColaMDReader/EditorWeb')
const verify = (mode) => execFileSync('/bin/bash', [join(root, 'scripts/verify-ios-web.sh'), root, mode], {
  encoding: 'utf8',
  maxBuffer: 8 * 1024 * 1024
})

if (process.argv[2] === '--inputs') {
  process.stdout.write(verify('--inputs'))
  process.exit(0)
}

// Hidden source maps identify the modules in the emitted chunks. The maps exist
// only during packaging and must be removed before hashing or copying resources.
const maps = readdirSync(output, { recursive: true }).filter((path) => path.endsWith('.map'))
if (maps.length === 0) throw new Error('Build the iOS bundle with --sourcemap hidden to inventory its dependencies')
const packages = new Map()
for (const map of maps) {
  const path = join(output, map)
  const { sources } = JSON.parse(readFileSync(path, 'utf8'))
  for (const source of sources ?? []) {
    const sourcePath = relative(root, resolve(dirname(path), source))
    const match = /^(node_modules\/(?:.*\/node_modules\/)?(?:@[^/]+\/)?[^/]+)\//.exec(sourcePath)
    if (!match || packages.has(match[1])) continue
    const directory = join(root, match[1])
    const { name, version, license } = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'))
    packages.set(match[1], { directory, name, version, license })
  }
  unlinkSync(path)
}

const notices = join(output, 'ThirdParty')
mkdirSync(notices, { recursive: true })
const inventory = ['# EditorWeb third-party notices', '', '| Package | Version | License | Files |', '| --- | --- | --- | --- |']
for (const { directory, name, version, license } of Array.from(packages.values()).sort((a, b) => a.name.localeCompare(b.name, 'en') || a.version.localeCompare(b.version, 'en'))) {
  const files = readdirSync(directory).filter((file) => /^(licen[sc]e|copying|copyright|notice|ofl)([._-]|$)/i.test(file)).sort()
  if (files.length === 0) throw new Error(`No license file found for ${name}@${version}`)
  const folder = `${name.replaceAll('/', '-')}-${version}`
  mkdirSync(join(notices, folder), { recursive: true })
  for (const file of files) copyFileSync(join(directory, file), join(notices, folder, file))
  inventory.push(`| ${name} | ${version} | ${license} | ${files.map((file) => `[${file}](${folder}/${file})`).join(', ')} |`)
}
if (packages.size === 0) throw new Error('EditorWeb dependency inventory is empty')
if (Array.from(packages.values()).some(({ name }) => name === 'katex')) {
  const fontLicense = 'KaTeX-Fonts-OFL.txt'
  copyFileSync(join(root, 'mobile/ios', fontLicense), join(notices, fontLicense))
  inventory.push(`| KaTeX fonts | | OFL-1.1 | [${fontLicense}](${fontLicense}) |`)
}
writeFileSync(join(notices, 'README.md'), `${inventory.join('\n')}\n`)

// Xcode's script sandbox grants literal paths, including directory entries.
const buildInputsName = 'BuildInputs.xcfilelist'
const buildInputs = new Set(['manifest.json', buildInputsName])
for (const file of Object.keys(JSON.parse(verify('--files')))) {
  buildInputs.add(file)
  for (let directory = dirname(file); directory !== '.'; directory = dirname(directory)) {
    buildInputs.add(directory)
  }
}
const xcodeInputs = [...buildInputs].sort().map((path) => `$(SRCROOT)/ColaMDReader/EditorWeb/${path}`)
writeFileSync(join(output, buildInputsName), `${xcodeInputs.join('\n')}\n`)

const sourceInventory = verify('--source-files')
const sourceSHA256 = createHash('sha256').update(sourceInventory).digest('hex')
if (sourceSHA256 !== process.argv[2]) throw new Error('EditorWeb sources changed during the build; run npm run build:ios again')
const manifest = {
  version: 1,
  sourceSHA256,
  sourceFiles: JSON.parse(sourceInventory),
  files: JSON.parse(verify('--files'))
}
const temporaryManifest = join(output, 'manifest.json.tmp')
writeFileSync(temporaryManifest, `${JSON.stringify(manifest, null, 2)}\n`)
renameSync(temporaryManifest, join(output, 'manifest.json'))
