import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

if (process.argv[2] === 'worker') {
  const { verifyWorkdir } = await import('./verify-workdir.mjs')
  const { dir } = verifyWorkdir('same-suite')
  const fixture = join(dir, 'fixture.md')
  writeFileSync(fixture, String(process.pid))
  process.send(fixture)
  process.once('message', () => {
    assert.equal(readFileSync(fixture, 'utf8'), String(process.pid))
    process.disconnect()
  })
} else {
  const home = mkdtempSync(join(tmpdir(), 'colamd-test-workdir-'))
  const workers = []
  function worker() {
    const child = spawn(process.execPath, [import.meta.filename, 'worker'], {
      env: { ...process.env, [process.platform === 'win32' ? 'USERPROFILE' : 'HOME']: home },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    })
    workers.push(child)
    return { child, fixture: once(child, 'message'), exit: once(child, 'exit') }
  }
  try {
    const first = worker()
    const [firstFixture] = await first.fixture
    const second = worker()
    const [secondFixture] = await second.fixture
    assert.notEqual(firstFixture, secondFixture)
    assert.equal(readFileSync(firstFixture, 'utf8'), String(first.child.pid))
    second.child.send('done')
    assert.deepEqual(await second.exit, [0, null])
    assert.equal(existsSync(secondFixture), false)
    assert.equal(readFileSync(firstFixture, 'utf8'), String(first.child.pid))
    first.child.send('done')
    assert.deepEqual(await first.exit, [0, null])
    assert.equal(existsSync(firstFixture), false)
    console.log('同名验收各自保留夹具，退出时只清理本轮')
  } finally {
    for (const child of workers) if (child.exitCode === null && child.signalCode === null) child.kill()
    rmSync(home, { recursive: true, force: true })
  }
}
