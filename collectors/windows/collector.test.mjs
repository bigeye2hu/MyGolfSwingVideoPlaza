import './test-environment.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { setTimeout } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { partners, selectPartner } from './partner-channels.mjs'

function copyCollector(root) {
  for (const name of ['collector.mjs','doremitech-records.mjs','partner-media.mjs','partner-channels.mjs',
    'discover.mjs','channel-preview.mjs','workbench-api.mjs','station-config.mjs']) {
    fs.copyFileSync(fileURLToPath(new URL(name, import.meta.url)), path.join(root,name))
  }
}

test('read-only handoff checks stable channel membership and the selected cached object', () => {
  const temp = fs.realpathSync(os.tmpdir())
  const state = fs.mkdtempSync(path.join(temp, 'huibei-handoff-test-'))
  const env = {...process.env, HUIBEI_QUEUE_HOME:state}
  const script = fileURLToPath(new URL('./collector.mjs',import.meta.url))
  const channelId = 'UCLLLLLLLLLLLLLLLLLLLLLL'
  const ids = ['fixtureID01','idOfVideo02','idOfVideo03']
  const sha = 'a'.repeat(64)
  function cli(args, expected=0) {
    const r=spawnSync(process.execPath,['--disable-warning=ExperimentalWarning',script,...args],
      {env,encoding:'utf8',windowsHide:true})
    assert.equal(r.status,expected,r.stderr||r.stdout)
    return expected ? r.stderr : JSON.parse(r.stdout)
  }
  let fixture
  try {
    cli(['status'])
    fixture = new DatabaseSync(path.join(state,'queue.sqlite'))
    fixture.exec('DROP TABLE source_channels') // simulate a pre-migration queue
    fixture.prepare('INSERT INTO queue VALUES (?,?,?,?,?,?,?,?)').run(
      sha,'video.mp4',7,12.5,'h264','aac','2026-01-01','waiting_backend')
    for (const id of ids) fixture.prepare('INSERT INTO sources VALUES (?,?)').run('youtube:'+id,sha)
    const cache=path.join(state,'media',sha+'.mp4')
    fs.writeFileSync(cache,'fixture')
    const first=cli(['handoff',ids[0]])
    assert.deepEqual(first,{
      platform:'youtube',sourcePlatform:'youtube',channelId,videoId:ids[0],sourceUrl:'https://www.youtube.com/watch?v='+ids[0],
      originalName:'video.mp4',localPath:cache,sha256:sha,bytes:7,seconds:12.5,videoCodec:'h264',audioCodec:'aac'
    })
    assert.equal(fixture.prepare("SELECT name FROM sqlite_master WHERE name='source_channels'").get(),undefined)
    assert.match(cli(['handoff',ids[1]],1),/频道/)
    const manifest=path.join(state,'channel-state.json')
    const observed={channel:'https://www.youtube.com/@fixture_primary/videos',channelId,frontier:[ids[1]],pending:[]}
    fs.writeFileSync(manifest,JSON.stringify(observed))
    cli(['scan'])
    fs.writeFileSync(manifest,JSON.stringify({...observed,channelId:'another-channel',frontier:[ids[2]]}))
    assert.equal(cli(['handoff',ids[1]]).videoId,ids[1])
    assert.match(cli(['handoff',ids[2]],1),/频道/)
    assert.match(cli(['handoff','not-a-youtube-video-id'],1),/11 位/)
    assert.match(cli(['handoff','idOfVideo04'],1),/队列/)
    fs.appendFileSync(cache,'changed')
    assert.match(cli(['handoff',ids[0]],1),/大小/)
    fs.unlinkSync(cache)
    assert.match(cli(['handoff',ids[0]],1),/副本缺失/)
  } finally {
    if (fixture) fixture.close()
    const dir=fs.realpathSync(state)
    assert.equal(path.dirname(dir),temp)
    assert.ok(path.basename(dir).startsWith('huibei-handoff-test-'))
    fs.rmSync(dir,{recursive:true,force:true})
  }
})

test('mapped sandbox outputs require a source-bound allow-file, including nested and legacy directory rules', () => {
  const temp = fs.realpathSync(os.tmpdir())
  const root = fs.mkdtempSync(path.join(temp, 'huibei-sandbox-import-'))
  const state = path.join(root, '.collector')
  const inbox = path.join(root, 'downloads', 'fixture_primary')
  const cliPath = path.join(root, 'collector.mjs')
  function cli(args, expected=0) {
    const child = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cliPath, ...args],
      {env:{...process.env, HUIBEI_QUEUE_HOME:state}, windowsHide:true, encoding:'utf8'})
    assert.equal(child.status,expected,child.stderr || child.stdout)
    return expected ? child.stderr : JSON.parse(child.stdout)
  }
  try {
    copyCollector(root)
    const dirs = ['normal','sandbox','fixtureID01','bound','opening'].map(n=>path.join(inbox,n,'nested'))
    for(const dir of dirs) fs.mkdirSync(dir,{recursive:true})
    const files = dirs.map(dir=>path.join(dir,'result.mp4'))
    const fixture = spawnSync('ffmpeg', ['-nostdin','-v','error','-f','lavfi','-i',
      'color=c=blue:s=96x64:r=12:d=1','-c:v','mpeg4',files[0]], {windowsHide:true})
    assert.equal(fixture.status,0,fixture.stderr?.toString())
    for (const p of files.slice(1)) fs.copyFileSync(files[0],p)
    cli(['allow-dir',inbox])
    cli(['allow-dir',dirs[1]])
    for (const [name,n] of [['sandbox-binding.json',3],['sandbox-opening.json',4]])
      fs.writeFileSync(path.join(state,name),JSON.stringify({outputDirectory:path.dirname(dirs[n])}))
    assert.match(cli(['allow-file',files[1]],1),/YouTube/)
    assert.match(cli(['allow-file',files[2],'wrong'],1),/YouTube/)
    const db = new DatabaseSync(path.join(state,'queue.sqlite'))
    db.prepare('INSERT INTO allowed VALUES (?,?,?)').run(files[4],'file',null)
    const appPath=path.join(root,'host-app.db')
    const app=new DatabaseSync(appPath)
    app.exec('CREATE TABLE dldata(url TEXT,dlfolder TEXT,savepath TEXT,finishfilename TEXT,isfinished INT)')
    app.prepare('INSERT INTO dldata VALUES(?,?,?,?,1)').run('https://www.youtube.com/watch?v=fixtureID02', null,null,files[1])
    app.close()
    cli(['set-doremitech-db',appPath])
    assert.deepEqual(cli(['scan']).counts,{settling:1})
    assert.deepEqual(db.prepare('SELECT p FROM observations').all().map(x=>x.p),[files[0]])
    cli(['allow-file',files[2],'youtube:fixtureID01'])
    fs.unlinkSync(path.join(state,'sandbox-binding.json'))
    fs.unlinkSync(path.join(state,'sandbox-opening.json'))
    cli(['scan'])
    db.prepare('UPDATE observations SET since=0').run()
    assert.equal(cli(['scan']).errorCount,0)
    const status=cli(['status'])
    assert.deepEqual(status.source_ids,['youtube:fixtureID01'])
    assert.equal(status.waiting_backend,1)
    assert.deepEqual(db.prepare('SELECT p FROM observations ORDER BY p').all().map(x=>x.p),[files[0],files[2]].sort())
    db.close()
  } finally {
    const dir=fs.realpathSync(root)
    assert.equal(path.dirname(dir),temp)
    assert.ok(path.basename(dir).startsWith('huibei-sandbox-import-'))
    fs.rmSync(dir,{recursive:true,force:true})
  }
})

test('partner media requires the per-video grant and keeps its own identity across process restarts', () => {
  const temp = fs.realpathSync(os.tmpdir())
  const root = fs.mkdtempSync(path.join(temp, 'huibei-partner-media-'))
  const home = path.join(root,'.collector')
  const inbox = path.join(root,'downloads','youtube-sandbox')
  const file = path.join(inbox,'actual output.mp4')
  const id = 'idOfVideo01'
  const source = 'youtube:'+id
  const {fixtureB, fixtureA} = partners
  let db
  function cli(args, expected=0) {
    const r=spawnSync(process.execPath,['--disable-warning=ExperimentalWarning',path.join(root,'collector.mjs'),...args],
      {env:{...process.env,HUIBEI_QUEUE_HOME:home},encoding:'utf8',windowsHide:true})
    assert.equal(r.status,expected,r.stderr || r.stdout)
    return expected ? r.stderr || r.stdout : JSON.parse(r.stdout)
  }
  try {
    copyCollector(root)
    fs.mkdirSync(inbox,{recursive:true})
    const generated = spawnSync('ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','color=c=blue:s=96x64:r=12:d=1','-c:v','mpeg4',file],{windowsHide:true})
    assert.equal(generated.status,0,generated.stderr?.toString())
    cli(['allow-dir',path.dirname(inbox)])
    assert.deepEqual(cli(['scan']).counts,{})
    assert.match(cli(['allow-partner-file',file,source,fixtureB.id],1),/授权/)
    selectPartner(home,'fixtureB','videos',id,()=>({channelId:fixtureB.id,kind:'videos',filter:'Public',hasMore:false,
      entries:[{id,title:'FixtureB lesson',url:'https://www.youtube.com/watch?v='+id}]}))
    assert.match(cli(['allow-partner-file',file,source,fixtureA.id],1),/授权/)
    const args=['allow-partner-file',file,source,fixtureB.id]
    assert.equal(cli(args).source,source)
    cli(args)
    const conflicting = path.join(root,'other.mp4')
    fs.copyFileSync(file,conflicting)
    cli(['allow-file',conflicting,source])
    assert.deepEqual(cli(['scan']).counts,{settling:1})
    db = new DatabaseSync(path.join(home,'queue.sqlite'))
    db.prepare('UPDATE observations SET since=0').run()
    assert.deepEqual(cli(['scan']).counts,{queued:1})
    const info=cli(['handoff',id])
    assert.equal(info.sourcePlatform,'youtube')
    assert.equal(info.channelId,fixtureB.id)
    assert.equal(info.title,'FixtureB lesson')
    assert.equal(info.originalName,path.basename(file))
    assert.equal(info.kind,'videos')
    assert.equal(cli(['status']).waiting_backend,1)
    assert.deepEqual(cli(['scan']).counts,{known:1})
    assert.equal(cli(['handoff',id]).sha256,info.sha256)
    db.prepare('UPDATE source_channels SET channel_id=? WHERE source=?').run(fixtureA.id,source)
    assert.match(cli(['handoff',id],1),/冲突/)
    db.prepare('UPDATE source_channels SET channel_id=? WHERE source=?').run(fixtureB.id,source)
    fs.appendFileSync(file,'changed')
    assert.match(cli(['scan'],1),/已完成文件已变化/)
    const rights = new DatabaseSync(path.join(home,'partner-channels.sqlite'))
    rights.prepare('UPDATE jobs SET eligible=0 WHERE id=?').run(id)
    rights.close()
    assert.match(cli(['handoff',id],1),/授权/)
  } finally {
    db?.close()
    const resolved=fs.realpathSync(root)
    assert.equal(path.dirname(resolved),temp)
    assert.ok(path.basename(resolved).startsWith('huibei-partner-media-'))
    fs.rmSync(resolved,{recursive:true,force:true})
  }
})

test('stable authorized MP4s survive restarts, pause and duplicate scans', async () => {
  const prefix = path.join(fs.realpathSync(os.tmpdir()), 'huibei-queue-test-')
  const dir = fs.mkdtempSync(prefix)
  const env = { ...process.env, HUIBEI_QUEUE_HOME: path.join(dir, 'state') }
  const script = fileURLToPath(new URL('./collector.mjs', import.meta.url))
  const file = name => path.join(dir, name + '.mp4')
  function cli(args, expected = 0) {
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', script, ...args],
      { env, encoding: 'utf8', windowsHide: true })
    assert.equal(r.status, expected, r.stderr || r.stdout)
    return JSON.parse(r.stdout)
  }
  try {
    const sample = spawnSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i',
      'color=c=blue:s=96x64:r=12:d=1', '-c:v', 'mpeg4', file('sample')], { windowsHide: true })
    assert.equal(sample.status, 0, sample.stderr?.toString())
    fs.copyFileSync(file('sample'), file('copy'))
    fs.copyFileSync(file('sample'), file('alternate'))
    fs.appendFileSync(file('alternate'), Buffer.alloc(8))
    fs.writeFileSync(file('broken'), 'incomplete download')
    fs.copyFileSync(file('sample'), file('unlisted'))
    const clientPath = path.join(dir, 'client.db')
    const app = new DatabaseSync(clientPath)
    app.exec('CREATE TABLE dldata(url TEXT,dlfolder TEXT,savepath TEXT,finishfilename TEXT,isfinished INT)')
    const task = app.prepare('INSERT INTO dldata VALUES (?,?,?,?,?)')
    task.run('https://www.youtube.com/watch?v=fixtureID02', dir, null, 'sample.mp4', 1)
    task.run('https://example.org/watch?v=fixtureID02', dir, null, 'unlisted.mp4', 1)
    task.run('https://www.youtube.com/watch?v=01234567890', dir, null, 'unlisted.mp4', 1)
    task.run('https://www.youtube.com/watch?v=fixtureID02', dir, null, 'unlisted.mp4', 0)
    app.close()
    cli(['set-doremitech-db', clientPath])
    cli(['allow-file', file('copy')])
    cli(['allow-file', file('broken')])
    assert.equal(cli(['scan']).counts.settling, 3)
    cli(['pause'])
    assert.equal(cli(['scan']).paused, true)
    await setTimeout(10100)
    assert.equal(cli(['status']).waiting_backend, 0)
    cli(['resume'])
    const processed = cli(['scan'], 1)
    assert.equal(processed.counts.queued, 1)
    assert.equal(processed.counts.duplicate, 1)
    assert.equal(processed.errorCount, 1)
    const before = cli(['status'])
    assert.equal(before.waiting_backend, 1)
    assert.equal(before.recent[0].video, 'mpeg4')
    assert.equal(before.recent[0].seconds, 1)
    assert.deepEqual(before.source_ids, ['youtube:fixtureID02'])
    assert.equal(before.retry[0].p, file('broken'))
    fs.unlinkSync(file('sample'))
    const restored = cli(['scan'], 1)
    assert.deepEqual(restored.doremitech.unresolved_ids, ['fixtureID02'])
    assert.equal(restored.counts.known, 1)
    const object = path.join(before.media_directory, before.recent[0].sha256 + '.mp4')
    assert.deepEqual(fs.readFileSync(object), fs.readFileSync(file('copy')))
    assert.equal(cli(['status']).waiting_backend, 1)
    cli(['allow-file', file('alternate'), 'youtube:fixtureID02'])
    cli(['scan'], 1)
    await setTimeout(10100)
    assert.equal(cli(['scan'], 1).counts.duplicate, 1)
    assert.equal(cli(['status']).waiting_backend, 1)
  } finally {
    const target = fs.realpathSync(dir)
    assert.equal(path.dirname(target), path.dirname(prefix))
    assert.ok(path.basename(target).startsWith(path.basename(prefix)))
    fs.rmSync(target, { recursive: true, force: true })
  }
})
