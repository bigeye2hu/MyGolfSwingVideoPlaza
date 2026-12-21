import './test-environment.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {randomUUID} from 'node:crypto'
import {createRequire} from 'node:module'
import {readWorkbenchManifest} from './workbench-channels.mjs'
import {submitCatalogCandidates} from './youtube-catalog-sample.mjs'
import {catalogCapabilities} from './workbench-api.mjs'
import {resolveYouTubeHandle,syncYouTubeHandles} from './workbench-handles.mjs'
import {partners} from './partner-channels.mjs'

const require=createRequire(import.meta.url)
const repo='../../cloud-functions/'
test('a newly registered handle is resolved from public metadata and appears in the next real workbench channel manifest',async t=>{
  const {createPlazaTestDatabase}=require(repo+'testSupport/plazaDatabase')
  const {createContentStaffService}=require(repo+'videoPlaza/contentStaff')
  const {createContentWorkbench}=require(repo+'videoPlaza/contentWorkbench')
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'huibei-handle-e2e-'))
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
  const orgId='fixture',ownerSecret=randomUUID(),password=randomUUID(),db=createPlazaTestDatabase()
  const staff=createContentStaffService(db,{ownerSecret})
  const {token:owner}=await staff.issueOwnerSession({ownerSecret})
  await staff.createAccount({token:owner,role:'collector',username:'fixture-resolver',displayName:'Fixture',password})
  const {token}=await staff.login({username:'fixture-resolver',password})
  const service=createContentWorkbench(db,staff,{youtubeOrgId:orgId,requireManagedYouTube:true})
  const call=(action,params)=>service.handle(action,{...params,orgId},token)
  const channelId='UC'+'Y'.repeat(22),handle='@新教练·Golf',canonical='https://www.youtube.com/channel/'+channelId
  const coach=db.collection('plaza_coaches').doc('fixture')
  await coach.set({id:'fixture',name:'Fixture',externalLinks:[{platform:'youtube',url:new URL('/'+handle,'https://www.youtube.com').href}]})
  assert.equal((await readWorkbenchManifest(call,orgId)).configs.size,0)
  const html='<script>var ytInitialData='+JSON.stringify({metadata:{channelMetadataRenderer:{
    externalId:channelId,channelUrl:canonical,vanityChannelUrl:'http://www.youtube.com/'+handle}}})+'</script>'
  const opts={home,config:{orgId,bindingId:'fixture-binding'},call,isPaused:()=>false,
    resolve:h=>resolveYouTubeHandle(h,{proxyFor:()=>'',request:()=>html})}
  assert.equal((await syncYouTubeHandles(opts)).resolved,true)
  const channel=(await readWorkbenchManifest(call,orgId)).configs.get(channelId)
  assert.deepEqual(channel.scopes,{videos:true,shorts:false})
  assert.deepEqual(channel.authorizedNew,{videos:false,shorts:false})
  assert.equal((await syncYouTubeHandles(opts)).resolved,false)
})
test('discovery references stay bounded and a newly eligible channel can still supply media slots in the same run',async t=>{
  const {createPlazaTestDatabase}=require(repo+'testSupport/plazaDatabase')
  const {createContentStaffService}=require(repo+'videoPlaza/contentStaff')
  const {createContentWorkbench}=require(repo+'videoPlaza/contentWorkbench')
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'huibei-catalog-e2e-'))
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
  const orgId='sample-org',channelId=partners.fixtureB.id, now=()=>Date.parse('2026-12-21T12:00:00+08:00')
  const db=createPlazaTestDatabase(),ownerSecret=randomUUID(),password=randomUUID()
  const staff=createContentStaffService(db,{ownerSecret,now})
  const {token:owner}=await staff.issueOwnerSession({ownerSecret})
  await staff.createAccount({token:owner,role:'collector',username:'fixture-sampler',displayName:'Fixture',password})
  const {token}=await staff.login({username:'fixture-sampler',password})
  const service=createContentWorkbench(db,staff,{youtubeOrgId:orgId,now})
  const call=(action,params)=>service.handle(action,{...params,orgId},token)
  await db.collection('plaza_coaches').doc('c').set({id:'c',name:'Fixture',externalLinks:[{platform:'youtube',url:'https://www.youtube.com/channel/'+channelId}]})
  await service.handle('SaveYouTubeChannelConfig',{coachId:'c',categoryId:'',scopes:{videos:true,shorts:false},
    authorizedNew:{videos:false,shorts:false},expectedRevision:0},owner)
  await service.handle('SaveDailyPlan',{douyinCount:0,youtubeCount:2,startTime:'09:00',enabled:true,expectedRevision:0},owner)
  await service.handle('RunDailyPlan',{requestId:'catalog-test-001'},owner)
  const items=['12345678901','ABCDEFGHIJK'].map(id=>({channelId,id,kind:'videos'}))
  const remote=await readWorkbenchManifest(call,orgId)
  assert.equal(remote.catalogDemand.remaining,2)
  const advance=()=>submitCatalogCandidates({home,config:{environment:'production',orgId},call,initialDemand:remote.catalogDemand,
    isPaused:()=>false,entriesFor:function*(){yield* items;return true},
    historyFor:(_home,_cfg,m)=>({ids:new Map([...m.rows.keys()].map(id=>[id,new Set(['工作台频道任务'])])),warnings:[]}),
    checks:()=>({metadata:item=>({title:'Fixture '+item.id}),close(){}})})
  assert.equal((await advance()).accepted,1)
  assert.equal((await advance()).accepted,1)
  const after=await readWorkbenchManifest(call,orgId)
  assert.equal(after.catalogDemand,null)
  assert.deepEqual([...after.rows.values()].map(row=>[row.selection,row.state]),
    Array.from({length:2},()=>['catalog','awaiting_rights']))
  await assert.rejects(call('ClaimYouTubeDailySlot',{channelId,sourceVideoId:items[0].id}),{code:'YOUTUBE_NOT_AUTHORIZED'})
  assert.equal((await db.collection('plaza_videos').where({}).get()).data.length,0)

  const second=partners.fixtureA
  await db.collection('plaza_coaches').doc('second').set({id:'second',name:'Second fixture',externalLinks:[{platform:'youtube',url:'https://www.youtube.com/channel/'+second.id}]})
  const videos={videos:true,shorts:false}
  await service.handle('SaveYouTubeChannelConfig',{coachId:'second',expectedRevision:0,categoryId:'',scopes:videos,
    authorizedNew:{videos:false,shorts:false},privateHistoryGrant:{...videos,includeFuture:false,evidence:'fixture agreement'}},owner)
  const extra=await readWorkbenchManifest(call,orgId)
  assert.equal(extra.catalogDemand.runId,remote.catalogDemand.runId)
  assert.deepEqual(extra.catalogDemand.eligibleScopes,{[second.id]:videos})
  const tooNew='22222222222',inScope='33333333333'
  const resumed=await submitCatalogCandidates({home,config:{environment:'production',orgId},call,initialDemand:extra.catalogDemand,
    isPaused:()=>false,isNew:()=>false,entriesFor:function*(_rotation,channel,kind){
      assert.equal(channel.channelId,second.id)
      for(const id of [tooNew,inScope])yield {channelId:second.id,kind,id}
      return true
    },historyFor:()=>({ids:new Map(),warnings:[]}),checks:()=>({
      metadata:({id})=>({title:'Fixture '+id,sourcePublishedBy:now()+(id===tooNew?1000:-1000)}),close(){}})})
  assert.equal(resumed.outsideGrant,1);assert.equal(resumed.accepted,1)
  const refreshed=await readWorkbenchManifest(call,orgId)
  assert.equal(refreshed.rows.get(inScope).state,'authorized')
  assert.equal(refreshed.rows.has(tooNew),false)
  assert.equal(refreshed.rows.size,3)
  await call('HeartbeatYouTubeCollector',{...catalogCapabilities,ready:true,scanned:true,available:1})
  assert.equal((await call('ClaimYouTubeDailySlot',{channelId:second.id,sourceVideoId:inScope})).permitted,true)
})
