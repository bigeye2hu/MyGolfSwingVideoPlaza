import './test-environment.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {partners, catalogPartner, selectPartner, configurePartner, readPartnerJobs, readPartnerJob, scanPartners} from './partner-channels.mjs'

const old='fixtureID04', fresh='fixtureID03', newest='fixtureID05', short='fixtureID06'
function temp(t) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'huibei-partners-'))
  t.after(()=>fs.rmSync(home,{force:true,recursive:true}))
  return home
}
function loader(catalog) {
  return (channel,kind)=>{
    const ids=catalog[channel.id]?.[kind]
    if(!ids) throw Error('offline')
    return {channelId:channel.id,kind,filter:channel===partners.fixtureB && kind==='videos'?'Public':'Latest',
      hasMore:false,entries:ids.map(id=>({id,title:id,url:'https://www.youtube.com/'+(kind==='shorts'?'shorts/':'watch?v=')+id}))}
  }
}

test('one verified Public selection survives restart without enrolling the channel; reject mismatched catalog evidence',t=>{
  const home=temp(t), p=partners.fixtureB
  const fetch=loader({[p.id]:{videos:[old,fresh]}})
  assert.deepEqual(scanPartners(home,()=>{throw Error('must stay offline')}),{results:[],errors:[]})
  assert.deepEqual(readPartnerJobs(home),[])
  assert.equal(readPartnerJob(home,fresh),null)
  for (const mutate of [
    list=>({...list,channelId:partners.fixtureA.id}), list=>({...list,filter:'Latest'}), list=>({...list,kind:'shorts'}),
    list=>({...list,entries:list.entries.map(e=>({...e,url:'https://youtube.com/@other'}))})
  ]) assert.throws(()=>selectPartner(home,'fixtureB','videos',fresh,(...args)=>mutate(fetch(...args))))
  assert.throws(()=>selectPartner(home,'fixtureB','videos',newest,fetch),/未在/)
  selectPartner(home,'fixtureB','videos',fresh,fetch)
  selectPartner(home,'fixtureB','videos',fresh,fetch)
  assert.deepEqual(readPartnerJobs(home),[readPartnerJob(home,fresh)])
  assert.equal(readPartnerJob(home,fresh).selection,'manual')
  assert.equal(readPartnerJob(home,old),null)
  assert.deepEqual(scanPartners(home),{results:[],errors:[]})
})

test('enable channels independently, preserve checkpoint during outage, keep ungranted discoveries pending',t=>{
  const home=temp(t)
  const catalog={
    [partners.fixtureA.id]:{videos:[old]},
    [partners.fixtureB.id]:{shorts:[short]}
  }
  const fetch=loader(catalog)
  configurePartner(home,'fixtureA','videos',true,fetch)
  configurePartner(home,'fixtureB','shorts',false,fetch)
  assert.deepEqual(readPartnerJobs(home),[])
  catalog[partners.fixtureA.id].videos=[fresh,old]
  catalog[partners.fixtureB.id].shorts=[newest,short]
  const offlineFixtureA=(p,k)=>{if(p===partners.fixtureA)throw Error('offline');return fetch(p,k)}
  const interrupted=scanPartners(home,offlineFixtureA)
  assert.equal(interrupted.results[0].added,1)
  assert.equal(interrupted.errors.length,1)
  assert.equal(readPartnerJob(home,newest),null)
  const retry=scanPartners(home,fetch)
  assert.deepEqual(retry.errors,[])
  assert.equal(retry.results[0].added,1)
  assert.equal(readPartnerJob(home,fresh).channelId,partners.fixtureA.id)
  assert.deepEqual(scanPartners(home,fetch).results.map(x=>x.added),[0,0])
  selectPartner(home,'fixtureB','shorts',newest,fetch)
  assert.equal(readPartnerJob(home,newest).url,'https://www.youtube.com/watch?v='+newest)
  configurePartner(home,'fixtureA','off',false,fetch)
  assert.equal(readPartnerJob(home,fresh),null)
  assert.equal(readPartnerJob(home,newest).eligible,true)
})

test('incomplete enable or unrecognizable gap cannot move the cursor; competing reconfigure cannot commit stale reads',t=>{
  const home=temp(t), channel=partners.fixtureA
  const catalog={[channel.id]:{videos:[old],shorts:[short]}}
  const fetch=loader(catalog)
  assert.throws(()=>configurePartner(home,'fixtureA','both',true,(...args)=>({...fetch(...args),hasMore:true})),/未读全/)
  assert.deepEqual(scanPartners(home),{results:[],errors:[]})
  configurePartner(home,'fixtureA','videos',true,fetch)
  catalog[channel.id].videos=[fresh]
  assert.match(scanPartners(home,fetch).errors[0].error,/旧边界/)
  assert.deepEqual(readPartnerJobs(home),[])
  catalog[channel.id].videos=[fresh,old]
  const stale=scanPartners(home,(p,k)=>{
    configurePartner(home,'fixtureA','off',false,fetch)
    return fetch(p,k)
  })
  assert.match(stale.errors[0].error,/另一轮/)
  assert.deepEqual(readPartnerJobs(home),[])
})

test('FixtureB Popular candidates include only IDs explicitly present in the complete Public catalog',()=>{
  const p=partners.fixtureB
  const full=loader({[p.id]:{videos:[old,fresh,newest]}})(p,'videos')
  const source=(partial)=>(_partner,_kind)=>(filter)=>filter==='Public'?
    {...full,entries:[full.entries[1]],hasMore:partial}:{...full,filter}
  assert.deepEqual(catalogPartner('fixtureB','videos','popular',1,source(false)).entries,[full.entries[1]])
  assert.throws(()=>catalogPartner('fixtureB','videos','popular',1,source(true)),/公开筛选未读全/)
})

test('change one channel to both tabs without rebaselining its ongoing tab; no backlog grant when rights expand',t=>{
  const home=temp(t), p=partners.fixtureA
  const catalog={[p.id]:{videos:[old],shorts:[short]}}
  const fetch=loader(catalog)
  configurePartner(home,'fixtureA','videos',true,fetch)
  catalog[p.id].videos=[fresh,old]
  configurePartner(home,'fixtureA','both',true,fetch)
  scanPartners(home,fetch)
  assert.deepEqual(readPartnerJobs(home).map(e=>e.id),[fresh])
  configurePartner(home,'fixtureA','both',false,fetch)
  catalog[p.id].shorts=[newest,short]
  scanPartners(home,fetch)
  configurePartner(home,'fixtureA','both',true,fetch)
  assert.deepEqual(readPartnerJobs(home),[])
})

test('manual pick, next scan and title update keep one authorized identity',t=>{
  const home=temp(t), p=partners.fixtureA
  const catalog={[p.id]:{videos:[old]}}
  const fetch=loader(catalog)
  configurePartner(home,'fixtureA','videos',false,fetch)
  catalog[p.id].videos=[fresh,old]
  selectPartner(home,'fixtureA','videos',fresh,fetch)
  const renamed=(channel,kind)=>{
    const list=fetch(channel,kind)
    return {...list,entries:list.entries.map(e=>({...e,title:'New display title'}))}
  }
  const result=scanPartners(home,renamed)
  assert.equal(result.results[0].added,0)
  assert.deepEqual(readPartnerJobs(home).map(e=>[e.id,e.title,e.selection]),[[fresh,'New display title','manual']])
})

test('operator commands show the source-bound media queue state; worker authorization stays separate',t=>{
  const home=temp(t), p=partners.fixtureB, source='youtube:'+fresh
  const fetch=loader({[p.id]:{videos:[fresh]}})
  const cli=(...args)=>JSON.parse(execFileSync(process.execPath,[
    '--disable-warning=ExperimentalWarning',fileURLToPath(new URL('./partner-channels.mjs',import.meta.url)),...args
  ],{env:{...process.env,HUIBEI_QUEUE_HOME:home},encoding:'utf8',windowsHide:true}))
  assert.equal(selectPartner(home,'fixtureB','videos',fresh,fetch).state,'awaiting_doremitech')
  const db=new DatabaseSync(path.join(home,'queue.sqlite'))
  try {
    db.exec(`CREATE TABLE sources(source TEXT PRIMARY KEY, sha256 TEXT);
      CREATE TABLE queue(sha256 TEXT PRIMARY KEY,state TEXT);
      INSERT INTO queue VALUES('digest','waiting_backend');`)
    assert.equal(cli('status').jobs[0].state,'awaiting_doremitech')
    db.prepare('INSERT INTO sources VALUES(?,?)').run(source,'digest')
    assert.equal(cli('status').jobs[0].state,'needs_reconcile')
    assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='source_channels'").get(),undefined)
    db.exec('CREATE TABLE source_channels(source TEXT PRIMARY KEY,channel_id TEXT)')
    db.prepare('INSERT INTO source_channels VALUES(?,?)').run(source,partners.fixtureA.id)
    assert.equal(cli('status').jobs[0].state,'needs_reconcile')
    db.prepare('UPDATE source_channels SET channel_id=? WHERE source=?').run(p.id,source)
    assert.equal(cli('status').jobs[0].state,'waiting_backend')
    assert.equal(cli('configure','fixtureB','off').jobs[0].state,'waiting_backend')
    assert.equal(cli('select','fixtureB','videos',fresh).queueState,'waiting_backend')
    assert.equal(readPartnerJob(home,fresh).state,'awaiting_doremitech')
    assert.equal(readPartnerJobs(home)[0].state,'awaiting_doremitech')
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM queue').get().n,1)
  } finally { db.close() }
})
