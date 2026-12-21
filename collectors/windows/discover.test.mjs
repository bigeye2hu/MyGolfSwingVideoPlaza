import './test-environment.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { parsePublicPage } from './discover.mjs'

test('restart catches up across pages, deduplicates and reports interruptions', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'huibei-discover-test-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const stateFile = path.join(home, 'channel-state.json')
  const read = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  const runner = `
    import {scanPersisted} from ${JSON.stringify(new URL('./discover.mjs', import.meta.url).href)}
    const n = Number(process.argv[1])
    let pages = 0
    function page(offset = 0) {
      pages++
      if (n === -100 || (offset === 30 && n < 0)) throw Error('simulated disconnect')
      return { entries: Array.from({length: 30}, (_, i) => ({
        id: String(Math.abs(n) - i - offset).padStart(11, '0'), title: 'synthetic fixture'
      })), next: offset < 90 && n < 200 ? () => page(offset + 30) : null }
    }
    scanPersisted(page)
    console.log(pages)
    `
  const run = n => spawnSync(process.execPath, ['--input-type=module','-e', runner, '--', String(n)],
    { encoding: 'utf8', windowsHide: true, env: { ...process.env, HUIBEI_QUEUE_HOME: home } })
  const success = n => {
    const child = run(n)
    assert.equal(child.status, 0, child.stderr)
    return Number(child.stdout.trim())
  }
  success(100)
  const original = read()
  assert.equal(original.pending.length, 0)
  assert.equal(run(-100).status, 1)
  assert.deepEqual(read(), original)
  assert.equal(success(108), 1)
  assert.deepEqual(read().pending.map(e => Number(e.id)), Array.from({length: 8}, (_, i) => 101 + i))
  assert.ok(read().pending.every(e => e.state === 'awaiting_doremitech'))
  success(108)
  assert.equal(read().pending.length, 8)
  const before = read().frontier
  assert.equal(success(-175), 2)
  assert.deepEqual(read().frontier, before)
  assert.ok(read().gap.retry)
  assert.equal(success(175), 3)
  assert.equal(read().gap, null)
  assert.deepEqual(read().pending.map(e => Number(e.id)), Array.from({length: 75}, (_, i) => 101 + i))
  assert.equal(success(175), 1)
  assert.equal(read().pending.length, 75)
  success(250)
  const gap = read().gap
  assert.equal(gap.intervals.length, 1)
  assert.equal(gap.intervals[0].visibleAtReturn.length, 30)
  assert.equal(read().pending.length, 75)
  success(251)
  assert.deepEqual(read().gap.intervals, gap.intervals)
  assert.equal(read().pending.at(-1).id, '00000000251')
})

test('only normal video cards within the selected Videos tab qualify', () => {
  const card = (href) => ({ richItemRenderer: { content: { videoRenderer: {
    title: { runs: [{ text: 'title' }] },
    navigationEndpoint: { commandMetadata: { webCommandMetadata: { url: href } } }
  } } } })
  const tab = (selected, url, items) => ({ tabRenderer: { selected,
    endpoint: { commandMetadata: { webCommandMetadata: { url } } },
    content: { richGridRenderer: { contents: items } } } })
  const tabs = [tab(false, '/@fixture_primary/shorts', [card('/watch?v=ignored0000')]),
    tab(true, '/@fixture_primary/videos', [card('/watch?v=00000000001'), card('/shorts/00000000002')])]
  const metadata = { channelMetadataRenderer: { externalId: 'UCLLLLLLLLLLLLLLLLLLLLLL' } }
  const html = 'var ytInitialData = ' + JSON.stringify({metadata, contents: {twoColumnBrowseResultsRenderer: {tabs}}}) + ';</script>'
  assert.deepEqual(parsePublicPage(html).entries, [{id: '00000000001', title: 'title'}])
  assert.throws(() => parsePublicPage(html.replace(metadata.channelMetadataRenderer.externalId, 'other_channel')))
  assert.throws(() => parsePublicPage(html.replace('/@fixture_primary/videos', '/@fixture_primary/shorts')))
})
