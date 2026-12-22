import './test-environment.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {partners,readPartnerJobs,selectPartner} from './partner-channels.mjs'
import {readWorkbenchManifest,syncWorkbenchChannels} from './workbench-channels.mjs'
import {submitCatalogCandidates} from './youtube-catalog-sample.mjs'

const orgId='isolated', channel=partners.fixtureB, old='fixtureID04', sample='fixtureID03', next='fixtureID05'
function fixture(t){
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'huibei-cloud-'))
  t.after(()=>fs.rmSync(home,{force:true,recursive:true}))
  const settings={version:1,username:'collector-1',orgId,origin:'https://stage.example.invalid',
    endpoint:'https://stage.example.invalid/api',bindingId:randomUUID()}
  const bind=()=>fs.writeFileSync(path.join(home,'workbench.json'),JSON.stringify(settings))
  const c={orgId,channelId:channel.id,channelUrl:channel.url,coachId:'coach-a',revision:0,
    scopes:{videos:false,shorts:false},authorizedNew:{videos:false,shorts:false},scopeEpoch:{videos:0,shorts:0},categoryId:'driver'}
  const rows=new Map(), entries=[old,sample]
  function add(id,state='awaiting_verification',selection='manual'){
    const row={orgId,coachId:c.coachId,sourceVideoId:id,kind:'videos',channelId:c.channelId,categoryId:c.categoryId,
      title:state==='awaiting_verification'?'':'video '+id,state,selection,resultVideoId:state==='draft_created'?'draft-a':''}
    rows.set(id,row)
    return row
  }
  const loader=(p,kind)=>({channelId:p.id,filter:'Public',kind,hasMore:false,entries:entries.map(id=>
    ({id,title:'video '+id,url:'https://www.youtube.com/watch?v='+id}))})
  async function call(name,p){
    assert.equal(p.orgId,orgId)
    if(name==='GetYouTubeCollectorManifest') {
      const list=[...rows.values()].sort((a,b)=>a.sourceVideoId.localeCompare(b.sourceVideoId))
      return structuredClone({success:true,orgId,configs:[c],tasks:list.slice((p.page-1)*p.pageSize,p.page*p.pageSize),
        page:p.page,pageSize:p.pageSize,total:list.length})
    }
    assert.equal(name,'ConfirmYouTubeDiscovery')
    assert.equal(p.configRevision,c.revision)
    const task=rows.get(p.sourceVideoId)||add(p.sourceVideoId,'awaiting_rights','new')
    task.title=p.title
    task.state=task.selection==='manual'||c.authorizedNew[p.kind]?'authorized':'awaiting_rights'
    return {success:true,task:structuredClone(task)}
  }
  const run=(opts={})=>syncWorkbenchChannels({home,orgId,call,loader,pageSize:1,...opts})
  return {home,c,settings,bind,rows,entries,add,loader,call,run}
}
test('manual requests verify public origin before dispatch, survive transient errors and distinguish completed drafts',async t=>{
  const f=fixture(t)
  selectPartner(f.home,'fixtureB','videos',old,f.loader)
  assert.deepEqual(readPartnerJobs(f.home).map(j=>j.id),[old])
  f.bind();f.add(sample)
  assert.deepEqual(readPartnerJobs(f.home),[])
  const hidden=await f.run({loader:(...a)=>({...f.loader(...a),filter:'Latest'})})
  assert.equal(hidden.errors.length,1);assert.deepEqual(readPartnerJobs(f.home),[])
  const success=await f.run()
  assert.deepEqual(success.tasks.map(v=>v.sourceVideoId),[sample])
  assert.deepEqual(readPartnerJobs(f.home).map(j=>j.id),[sample])
  assert.deepEqual((await f.run({loader:()=>{throw Error('channel offline')}})).tasks.map(j=>j.sourceVideoId),[sample])
  await assert.rejects(f.run({call:async()=>{throw Error('workbench offline')}}),/offline/)
  assert.deepEqual(readPartnerJobs(f.home),[])
  f.add(sample,'draft_created')
  const done=await f.run()
  assert.deepEqual(done.tasks,[]);assert.equal(done.completedTasks[0].resultVideoId,'draft-a')
  assert.deepEqual(readPartnerJobs(f.home),[])
  const status=JSON.parse(execFileSync(process.execPath,['--disable-warning=ExperimentalWarning',fileURLToPath(new URL('./partner-channels.mjs',import.meta.url)),'status'],
    {encoding:'utf8',env:{...process.env,HUIBEI_QUEUE_HOME:f.home}}))
  assert.equal(status.managed,true);assert.equal(status.jobs[0].state,'draft_created')
  assert.equal(status.channels[0].coachId,'coach-a');assert.deepEqual(status.channels[0].scopes.map(s=>s.enabled),[false,false])
  assert.throws(()=>selectPartner(f.home,'fixtureB','videos',old,f.loader),/工作台管理/)
  fs.unlinkSync(path.join(f.home,'workbench.json'))
  assert.deepEqual(readPartnerJobs(f.home).map(j=>j.id),[old])
})
test('each scope has an independent baseline; restored checkpoints find new IDs and never infer new grants',async t=>{
  const f=fixture(t);f.bind()
  f.c.scopes.videos=true;f.c.scopeEpoch.videos=1
  assert.deepEqual((await f.run()).tasks,[])
  f.entries.unshift(next)
  let fail=true
  const intermittent=(name,p)=>{if(name==='ConfirmYouTubeDiscovery'&&fail)throw Error('offline');return f.call(name,p)}
  assert.equal((await f.run({call:intermittent})).errors.length,1)
  fail=false
  await f.run({call:intermittent})
  assert.equal(f.rows.get(next).state,'awaiting_rights')
  f.c.authorizedNew.videos=true; f.c.revision++; f.c.scopeEpoch.videos++
  await f.run()
  assert.deepEqual(readPartnerJobs(f.home),[])
  const newId='bbbbbbbbbbb'
  f.entries.unshift(newId)
  assert.deepEqual((await f.run()).tasks.map(t=>t.sourceVideoId),[newId])
  f.c.authorizedNew.videos=false;f.c.scopeEpoch.videos++;f.c.revision++
  f.rows.get(newId).state='awaiting_rights'
  assert.deepEqual((await f.run()).tasks,[]); assert.deepEqual(readPartnerJobs(f.home),[])
})
test('wrong organization, unstable pagination or changed local bindings invalidate the stored cloud grants',async t=>{
  const f=fixture(t);f.bind();f.add(sample,'authorized');f.add(old,'authorized')
  assert.equal((await f.run()).tasks.length,2)
  await assert.rejects(f.run({call:async(n,p)=>({...await f.call(n,p),orgId:'other'})}),/组织/)
  assert.deepEqual(readPartnerJobs(f.home),[])
  let calls=0
  await assert.rejects(f.run({call:async(n,p)=>{
    if(++calls===3)f.rows.get(sample).title='edited'
    return f.call(n,p)
  }}),/分页期间/)
  await f.run()
  f.settings.bindingId=randomUUID();f.bind()
  assert.deepEqual(readPartnerJobs(f.home),[])
})

test('a managed channel outside the legacy list requires a matching immutable UC identity and a daily slot',async t=>{
  const f=fixture(t)
  const id='UC'+'K'.repeat(22)
  Object.assign(f.settings,{version:2,environment:'production',origin:'https://www.workbench.example.invalid',
    endpoint:'https://www.workbench.example.invalid/plaza-api/videoPlaza'})
  Object.assign(f.c,{channelId:id,channelUrl:'https://www.youtube.com/channel/'+id})
  f.bind();f.add(sample)
  const loader=(p,k)=>{assert.equal(p.id,id);assert.equal(p.url,f.c.channelUrl);return {...f.loader(p,k),filter:'Latest'}}
  await assert.rejects(f.run({loader}),/名额/)
  await f.run({loader,admit:async()=>[]})
  assert.deepEqual(readPartnerJobs(f.home),[])
  await f.run({loader,admit:async tasks=>tasks})
  assert.equal(readPartnerJobs(f.home)[0].channelId,id)
  f.c.channelUrl='https://www.youtube.com/channel/'+channel.id
  await assert.rejects(f.run({loader,admit:async t=>t}),/配置/)
})
test('admission without a channel fallback requires the server AI capability and existing video authorization',async t=>{
  const f=fixture(t)
  f.bind();f.c.categoryId='';f.add(sample,'authorized');f.add(old,'awaiting_rights')
  let seen=[]
  const admit=async tasks=>{seen=tasks.map(task=>task.sourceVideoId);return tasks}
  assert.deepEqual((await f.run({admit})).tasks,[])
  assert.deepEqual(seen,[])
  const call=async(name,p)=>({...await f.call(name,p),aiClassificationEnabled:true})
  const ready=await f.run({admit,call})
  assert.equal(ready.aiClassificationEnabled,true)
  assert.deepEqual(seen,[sample]);assert.deepEqual(ready.tasks.map(task=>task.sourceVideoId),[sample])
})

test('production scans never register a whole feed and ordered authorized catalog tasks reach the normal receiver',async t=>{
  const f=fixture(t)
  Object.assign(f.settings,{version:2,environment:'production',origin:'https://www.workbench.example.invalid',
    endpoint:'https://www.workbench.example.invalid/plaza-api/videoPlaza'})
  f.c.scopes.videos=true;f.c.authorizedNew.videos=true
  f.bind()
  const run=()=>f.run({admit:async tasks=>tasks})
  await run()
  f.entries.unshift(next)
  const second=await run()
  assert.deepEqual(second.errors,[])
  assert.equal(f.rows.size,0)
  f.add(next,'authorized','catalog')
  const third=await run()
  assert.deepEqual(third.tasks.map(t=>t.sourceVideoId),[next])
  assert.deepEqual(readPartnerJobs(f.home).map(j=>[j.id,j.selection]),[[next,'catalog']])
})

test('an old server can supply existing tasks but cannot initiate new ordered intake',async t=>{
  const f=fixture(t)
  f.add(sample,'awaiting_rights','catalog')
  const catalogDemand={runId:'2026-12-21',remaining:2}
  const read=async supports=>readWorkbenchManifest(async(name,params)=>{
    assert.equal(params.supportsChannelSequence,true)
    assert.equal(params.supportsEligibleScopes,true)
    return {...await f.call(name,params),supportsChannelSequence:supports,catalogDemand}
  },orgId)
  const old=await read(undefined)
  assert.equal(old.rows.size,1);assert.equal(old.catalogDemand,null)
  assert.deepEqual((await read(true)).catalogDemand,catalogDemand)
})

test('eligible-only demand must carry its scope version and name active columns of registered channels',async t=>{
  const f=fixture(t)
  f.c.scopes.videos=true
  const base={runId:'2026-12-21',remaining:1,scopeKey:'a'.repeat(32)}
  const read=async demand=>readWorkbenchManifest(async(name,p)=>({...await f.call(name,p),
    supportsChannelSequence:true,catalogDemand:demand}),orgId)
  const flags={videos:true,shorts:false},eligibleScopes={[channel.id]:flags}
  assert.deepEqual((await read({...base,eligibleScopes})).catalogDemand.eligibleScopes,eligibleScopes)
  await assert.rejects(read({...base,eligibleScopes,scopeKey:undefined}),/范围/)
  await assert.rejects(read({...base,eligibleScopes,scopeKey:'stale'}),/版本/)
  await assert.rejects(read({...base,eligibleScopes:{[channel.id]:{videos:true,shorts:true}}}),/范围/)
  await assert.rejects(read({...base,eligibleScopes:{['UC'+'x'.repeat(22)]:flags}}),/范围/)
})

test('a new-release-only channel resumes from its baseline without submitting historical works one by one',async t=>{
  const f=fixture(t)
  Object.assign(f.settings,{version:2,environment:'production',origin:'https://www.workbench.example.invalid',
    endpoint:'https://www.workbench.example.invalid/plaza-api/videoPlaza'})
  Object.assign(f.c,{scopes:{videos:true,shorts:false},authorizedNew:{videos:true,shorts:false},
    privateHistoryGrant:{videos:false,shorts:false},appHistoryGrant:{videos:false,shorts:false}})
  f.bind()
  const demand={runId:'2026-12-21',remaining:1,scopeKey:'c'.repeat(32),eligibleScopes:{[channel.id]:f.c.scopes}}
  const calls=[]
  const opts={home:f.home,config:f.settings,initialDemand:demand,isPaused:()=>false,
    entriesFor:()=>assert.fail('the new-release ledger already identifies eligible entries'),
    manifest:async()=>({catalogDemand:demand,configs:new Map([[channel.id,f.c]])}),
    checks:()=>({metadata:item=>({title:item.id}),close(){}}),historyFor:()=>({ids:new Map(),warnings:[]}),
    call:async(name,p)=>{
      assert.equal(name,'ConfirmYouTubeDiscovery');assert.equal(p.observedNew,true)
      calls.push(p.sourceVideoId)
      return {success:true,orgId,catalogResult:'accepted'}
    }}
  await assert.rejects(submitCatalogCandidates(opts),/基线/)
  const scan=()=>f.run({admit:async tasks=>tasks})
  await scan()
  const interrupted=await submitCatalogCandidates({...opts,scanIssues:[{channelId:channel.id,error:'offline'}]})
  assert.equal(interrupted.exhausted,false)
  f.entries.unshift(next)
  await scan()
  assert.equal((await submitCatalogCandidates(opts)).accepted,1)
  assert.deepEqual(calls,[next])
})
