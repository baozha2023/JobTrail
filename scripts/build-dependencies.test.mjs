import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { load } from 'cheerio'

const require = createRequire(import.meta.url)
const builder = createRequire(require.resolve('electron-builder'))
const appBuilder = createRequire(builder.resolve('app-builder-lib'))

test('the builder ASAR crawler packs nested paths and respects dot-file filtering', async (t) => {
  const asar = appBuilder('@electron/asar')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jobtrail-asar-'))
  const file = path.join(root, 'app.asar')
  t.after(() => {
    asar.uncache(file)
    fs.rmSync(root, { recursive: true, force: true })
  })
  const source = path.join(root, '测试 folder')
  fs.mkdirSync(path.join(source, 'nested'), { recursive: true })
  fs.writeFileSync(path.join(source, 'nested', 'value.txt'), 'ok')
  fs.writeFileSync(path.join(source, '.hidden'), 'ignore')
  await asar.createPackageWithOptions(source, file, { dot: false })
  assert.equal(asar.extractFile(file, 'nested/value.txt').toString(), 'ok')
  assert.equal(
    asar.listPackage(file).some((entry) => entry.endsWith('.hidden')),
    false,
  )
})

test('the Windows build dependency cleans only tracked temporary files and directories', async () => {
  const installer = createRequire(appBuilder.resolve('electron-winstaller'))
  const temp = installer('temp').track()
  for (const cleanup of [temp.cleanupSync, temp.cleanup]) {
    const directory = temp.mkdirSync('jobtrail-temp-')
    const file = temp.openSync('jobtrail-temp-')
    fs.closeSync(file.fd)
    fs.writeFileSync(path.join(directory, 'nested.txt'), 'test')
    assert.deepEqual(await cleanup(), { files: 1, dirs: 1 })
    assert.equal(fs.existsSync(file.path), false)
    assert.equal(fs.existsSync(directory), false)
  }
})

test('Cheerio still supports grouped selectors, filters and escaped attribute values', () => {
  const $ = load('<ul><li data-id="a:b">1</li><li>2</li><li class="skip">3</li></ul>')
  assert.equal($('ul > li[data-id="a:b"], li:nth-child(2)').text(), '12')
  assert.equal($('li').filter(':not(.skip)').last().text(), '2')
})
