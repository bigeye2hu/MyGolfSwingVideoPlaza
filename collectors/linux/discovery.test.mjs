import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {scanOnce} from './discovery.mjs'
import {createTikHubCatalog} from './tikhub-catalog.mjs'

function fixture(t) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'plaza-discovery-'))
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
  const id='UC'+'f'.repeat(22),item={id:'Fixture0001',channelId:id,kind:'videos'}
  const channel={channelId:id,coachId:'fixture',revision:1,scopes:{videos:true,shorts:false},
    scopeEpoch:{videos:1,shorts:0},authorizedNew:{videos:false},appHistoryGrant:{videos:true}}
  const demand={runId:'fixture-batch',remaining:1}
  const cfg={orgId:'fixture',origin:'https://fixture.invalid',bindingId:'test',environment:'production'}
  const events=[]
  const opts={home,config:cfg,manifest:async()=>({discoveryOwner:'linux',catalogDemand:demand,
    configs:new Map([[id,channel]]),rows:new Map()}),readEntries:function*(){yield item;return true},
    readMetadata:()=>({title:'Synthetic golf lesson',sourcePublishedBy:1}),
    call:async(name,params)=>{
      events.push([name,params])
      if(name==='Report')return {success:true}
      assert.equal(name,'ConfirmYouTubeDiscovery')
      return {success:true,orgId:cfg.orgId,catalogResult:'accepted'}
    }}
  return {opts,events,demand,item}
}

test('native Linux runtime can select a catalog item with SQLite and without a Windows heartbeat',async t=>{
  const {opts,events,demand,item}=fixture(t)
  const result=await scanOnce(opts)
  assert.deepEqual(result,{state:'selected',runId:demand.runId,accepted:1})
  assert.deepEqual(events.map(([name,p])=>name==='Report'?p.state:p.sourceVideoId),['scanning',item.id,'selected'])
})

test('an unavailable channel reports failure rather than an empty catalog',async t=>{
  const {opts,events,demand}=fixture(t)
  await assert.rejects(scanOnce({...opts,readEntries:function*(){throw Error('fixture offline')}}),/fixture offline/)
  assert.deepEqual(events.at(-1),['Report',{state:'failed',runId:demand.runId}])
})

test('real TikHub adapter shape flows through the cloud batch discovery engine',async t=>{
  const {opts,events,item}=fixture(t)
  const catalog=createTikHubCatalog({request:(route,p)=>{
    if(route==='get_channel_videos')return {channel:{id:item.channelId},videos:[{video_id:item.id,title:'Fixture'}]}
    assert.equal(route,'get_video_info')
    assert.equal(p.video_id,item.id)
    return {video_id:item.id,channel_id:item.channelId,title:'Fixture',publish_date:'2026-12-01'}
  }})
  assert.equal((await scanOnce({...opts,readEntries:catalog.readEntries,readMetadata:catalog.readMetadata,
    readDirectory:catalog.list})).state,'selected')
  const [_,p]=events.find(([name])=>name==='ConfirmYouTubeDiscovery')
  assert.equal(p.sourceVideoId,item.id)
  assert.equal(p.channelId,item.channelId)
  assert.equal(p.title,'Fixture')
})

test('incomplete initial baseline does not block history references or mark them as new',async t=>{
  const {opts,events,item,demand}=fixture(t)
  const snapshot=await opts.manifest()
  const channel=snapshot.configs.get(item.channelId)
  channel.authorizedNew.videos=true
  channel.appHistoryGrant.videos=false
  channel.privateHistoryGrant={videos:false}
  opts.manifest=async()=>snapshot
  const readInitialDirectory=()=>({hasMore:true})
  const result=await scanOnce({...opts,readInitialDirectory})
  assert.equal(result.state,'selected')
  const [,params]=events.find(([name])=>name==='ConfirmYouTubeDiscovery')
  assert.equal(params.observedNew,undefined)
  events.length=0
  demand.scopeKey='eligible-fixture'
  demand.eligibleScopes={[item.channelId]:{videos:true}}
  assert.equal((await scanOnce({...opts,readInitialDirectory})).state,'scanning')
  assert.deepEqual(events.map(([name,p])=>[name,p.state]),[['Report','scanning'],['Report','scanning']])
})
