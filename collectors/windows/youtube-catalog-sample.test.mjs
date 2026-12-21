import './test-environment.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {openRotation,orderedEntries} from './youtube-channel-order.mjs'
import {verifyPublicItem,readPublicItem,submitCatalogCandidates} from './youtube-catalog-sample.mjs'

const one='abcdefghijk',two='lmnopqrstuv',three='11111111111',four='22222222222'
const coach1='UC'+'A'.repeat(22),coach2='UC'+'B'.repeat(22)
test('verifies the selected video ID and channel ID on the public watch page before accepting its title',()=>{
  const item={id:one,channelId:coach1,url:'https://www.youtube.com/watch?v='+one}
  const contents=[{videoPrimaryInfoRenderer:{title:{runs:[{text:'挥杆'},{text:'教学'}]}}},
    {videoSecondaryInfoRenderer:{owner:{videoOwnerRenderer:{navigationEndpoint:{browseEndpoint:{browseId:coach1}}}}}}]
  const page={currentVideoEndpoint:{watchEndpoint:{videoId:one}},
    contents:{twoColumnWatchNextResults:{results:{results:{contents}}}}}
  const request=url=>{
    assert.equal(url,item.url+'&hl=en')
    return '<script>var ytInitialData = '+JSON.stringify(page)+';</script>'
  }
  assert.equal(verifyPublicItem(item,request,()=>''),'挥杆教学')
  const info={videoDetails:{channelId:coach1,videoId:one},microformat:{playerMicroformatRenderer:{publishDate:'2026-12-19'}}}
  const pageWithPlayer=url=>request(url)+'<script>var ytInitialPlayerResponse = '+JSON.stringify(info)+';</script>'
  assert.equal(readPublicItem(item,pageWithPlayer,()=>'').sourcePublishedBy,Date.parse('2026-12-20T11:59:59.999Z'))
  info.microformat.playerMicroformatRenderer.publishDate='2026-12-19T10:23:45-08:00'
  assert.equal(readPublicItem(item,pageWithPlayer,()=>'').sourcePublishedBy,Date.parse('2026-12-19T18:23:45Z'))
  info.videoDetails.channelId=coach2
  assert.equal(readPublicItem(item,pageWithPlayer,()=>'').sourcePublishedBy,undefined)
  page.engagementPanels=[{engagementPanelSectionListRenderer:{content:{structuredDescriptionContentRenderer:{
    items:[{videoDescriptionHeaderRenderer:{publishDate:{simpleText:'Dec 10, 2026'}}}]}}}}]
  assert.equal(readPublicItem(item,request,()=>'').sourcePublishedBy,Date.parse('2026-12-11T11:59:59.999Z'))
  assert.throws(()=>verifyPublicItem({...item,channelId:coach2},request,()=>''),/未能确认/)
  page.currentVideoEndpoint.watchEndpoint.videoId=two
  assert.throws(()=>verifyPublicItem(item,request,()=>''),/未能确认/)
})

const cfg={orgId:'test',origin:'unit',bindingId:'isolated',environment:'production'}
const chan=channelId=>({channelId,scopes:{videos:true},scopeEpoch:{videos:1},revision:8})
const folder=t=>{
  const h=mkdtempSync(path.join(os.tmpdir(),'ordered-'))
  t.after(()=>rmSync(h,{force:true,recursive:true}))
  return h
}
test('walks a channel in page order, retaining the unfinished history page and restarting from real head changes',t=>{
  const home=folder(t),ch=chan(coach1)
  let head=[one,two]
  const continuation=token=>({continuationCommand:{token}})
  const calls=[]
  const open=()=>cursor=>{
    const key=cursor?.continuationCommand.token||'head'
    calls.push(key)
    const entries=key==='head'?head:key==='next'?[three,four]:[]
    const next=key==='head'?continuation('next'):null
    return {channelId:coach1,kind:'videos',entries:entries.map(id=>({id})),hasMore:!!next,continuation:next}
  }
  const read=()=>{
    const rotation=openRotation(home,cfg)
    assert.ok(rotation.acquire())
    try{return [...orderedEntries(rotation,ch,'videos',{open})].map(e=>e.id)}
    finally{rotation.close()}
  }
  assert.deepEqual(read(),[one,two,three,four]);assert.deepEqual(calls.splice(0),['head','next'])
  assert.deepEqual(read(),[one,two,three,four]);assert.deepEqual(calls.splice(0),['head'])
  head=[four,one]
  assert.deepEqual(read(),[four,one,two,three]);assert.deepEqual(calls.splice(0),['head'])
  assert.deepEqual(read(),[four,one,two,three]);assert.deepEqual(calls.splice(0),['head'])
  // Without a matching boundary, replay from the new first page.
  head=[three]
  assert.deepEqual(read(),[three,four]);assert.deepEqual(calls,['head','next'])
})
test('rotates one author and one new task per turn; skips old records on the same page, resumes older history after restart',async t=>{
  const home=folder(t),runId='2026-12-21'
  const configs=new Map([[coach2,chan(coach2)],[coach1,chan(coach1)]])
  const ids=new Map([[one,new Set(['工作台频道任务'])]])
  const remote={configs,rows:new Map(),issues:[],catalogDemand:{runId,remaining:2}},actions=[]
  const opts={home,config:cfg,initialDemand:remote.catalogDemand,manifest:async()=>remote,
    historyFor:()=>({ids,warnings:[]}),isPaused:()=>false,isNew:()=>false,
    entriesFor:function*(rotation,channel,kind){
      const values=channel.channelId===coach1?[one,two,four]:[three]
      for(const id of values)yield {channelId:channel.channelId,kind,id}
      return true
    },checks:()=>({metadata:item=>({title:'title-'+item.id}),close(){}}),
    call:async(name,body)=>{
      assert.equal(name,'ConfirmYouTubeDiscovery')
      assert.equal(body.catalogOrder,'channel_sequence')
      assert.equal(body.supportsChannelSequence,true)
      assert.equal(body.selection,'catalog')
      assert.equal(body.observedNew,undefined)
      assert.equal(body.configRevision,8)
      actions.push(body.sourceVideoId);ids.set(body.sourceVideoId,new Set(['工作台频道任务']))
      return {success:true,orgId:cfg.orgId,catalogResult:'accepted'}
    }}
  assert.equal((await submitCatalogCandidates(opts)).accepted,1)
  assert.equal((await submitCatalogCandidates(opts)).accepted,1)
  assert.equal((await submitCatalogCandidates(opts)).accepted,1)
  assert.deepEqual(actions,[two,three,four])
  const holder=openRotation(home,cfg)
  try{
    assert.ok(holder.acquire())
    assert.equal((await submitCatalogCandidates(opts)).busy,true)
  }finally{holder.close()}
  assert.equal(await submitCatalogCandidates({...opts,initialDemand:{runId:'stale',remaining:2}}),null)
  assert.equal(await submitCatalogCandidates({...opts,isPaused:()=>true}),null)
})
test('only a verified local source with a matching channel may rejoin intake without another download',async t=>{
  const home=folder(t),channel=chan(coach1),runId='2026-12-21'
  const previous=new Map([[one,new Set(['本机成品或待校验文件','哆来咪任务历史'])],[two,new Set(['点播交付队列'])],
    [three,new Set(['哆来咪任务历史'])]])
  const reusable=new Map([[one,coach2],[two,coach1],[three,coach1]])
  const opts={home,config:cfg,initialDemand:{runId,remaining:1},isPaused:()=>false,manifest:async()=>({
    catalogDemand:{runId,remaining:1},configs:new Map([[coach1,channel]])}),
    historyFor:()=>({ids:previous,reusable,warnings:[]}),checks:()=>({metadata:item=>({title:item.id}),close(){}}),
    entriesFor:function*(){for(const id of [one,two,three])yield {channelId:coach1,kind:'videos',id};return true},
    isNew:()=>true,call:async(_name,p)=>{
      assert.equal(p.sourceVideoId,three);assert.equal(p.scopeEpoch,1);assert.equal(p.observedNew,true)
      return {orgId:cfg.orgId,success:true,catalogResult:'accepted'}
    }}
  const report=await submitCatalogCandidates(opts)
  assert.equal(report.duplicates,2);assert.equal(report.accepted,1)
})

test('only reports an empty batch after both authors were exhausted; an unverified work remains retryable across restarts',async t=>{
  const home=folder(t),runId='2026-12-21',channels=[chan(coach1),chan(coach2)]
  const opts={home,config:cfg,initialDemand:{runId,remaining:2},isPaused:()=>false,
    manifest:async()=>({configs:new Map(channels.map(c=>[c.channelId,c])),catalogDemand:{runId,remaining:2}}),
    historyFor:()=>({ids:new Map(),warnings:[]}),checks:()=>({metadata(){throw Error('offline')},close(){}}),
    entriesFor:function*(){return true},isNew:()=>false,call:async()=>assert.fail()}
  assert.equal((await submitCatalogCandidates(opts)).exhausted,false)
  assert.equal((await submitCatalogCandidates(opts)).exhausted,true)
  const unverified=await submitCatalogCandidates({...opts,entriesFor:function*(){
    yield {id:one,kind:'videos',channelId:coach1};return true
  }})
  assert.equal(unverified.exhausted,false)
  assert.equal(unverified.unverified,1)
  const rotation=openRotation(home,cfg)
  try{assert.ok(rotation.retries(coach1,'videos',1).get(one)>Date.now())}
  finally{rotation.close()}
  assert.equal((await submitCatalogCandidates(opts)).exhausted,false)
})

test('mixed author lists rotate usable columns first, then return to discovery after those columns are exhausted',async t=>{
  const home=folder(t),other='UC'+'C'.repeat(22)
  const discovery=chan(coach1)
  const shorts={...chan(coach2),scopes:{videos:true,shorts:true},scopeEpoch:{videos:1,shorts:1},appHistoryGrant:{shorts:true}}
  const videos={...chan(other),privateHistoryGrant:{videos:true}}
  const demand={runId:'2026-12-21',remaining:3,scopeKey:'a'.repeat(32)}
  const remote={configs:new Map([discovery,shorts,videos].map(c=>[c.channelId,c])),catalogDemand:demand}
  const received=[],ledger=new Map()
  const items={[coach1]:{videos:one},[coach2]:{shorts:two,videos:four},[other]:{videos:three}}
  const opts={home,config:cfg,initialDemand:demand,isPaused:()=>false,isNew:()=>false,manifest:async()=>remote,
    historyFor:()=>({ids:ledger,warnings:[]}),checks:()=>({metadata:item=>({title:item.id}),close(){}}),
    entriesFor:function*(_rotation,channel,kind){
      const id=items[channel.channelId][kind]
      yield {channelId:channel.channelId,kind,id};return true
    },
    call:async(name,p)=>{
      assert.equal(name,'ConfirmYouTubeDiscovery');assert.equal(p.supportsEligibleScopes,true)
      assert.equal(p.catalogScopeKey,demand.scopeKey)
      received.push([p.channelId,p.kind,p.sourceVideoId]);ledger.set(p.sourceVideoId,new Set(['工作台频道任务']))
      return {success:true,orgId:cfg.orgId,catalogResult:'accepted'}
    }}
  for(let i=0;i<6;i++)await submitCatalogCandidates(opts)
  assert.deepEqual(received,[[coach2,'shorts',two],[other,'videos',three],[coach1,'videos',one],[coach2,'videos',four]])
})

test('a run filled with older discovery references can resume eligible-only intake and acknowledge exactly the current scope',async t=>{
  const home=folder(t),ch={...chan(coach2),scopes:{videos:true,shorts:true},scopeEpoch:{videos:1,shorts:1}}
  const demand={runId:'2026-12-21',remaining:1,scopeKey:'a'.repeat(32),eligibleScopes:{[coach2]:{videos:false,shorts:true}}}
  const ledger=new Map([[one,new Set(['工作台频道任务'])]])
  const remote={configs:new Map([[coach1,chan(coach1)],[coach2,ch]]),catalogDemand:demand}
  const calls=[]
  let interrupted=false
  const opts={home,config:cfg,initialDemand:demand,isPaused:()=>false,isNew:()=>false,manifest:async()=>remote,
    historyFor:()=>({ids:ledger,warnings:[]}),checks:()=>({metadata:item=>({title:item.id}),close(){}}),
    entriesFor:function*(_rotation,channel,kind){
      assert.equal(channel.channelId,coach2);assert.equal(kind,'shorts')
      for(const id of [one,two,three])yield {channelId:coach2,kind,id}
      return true
    },
    call:async(_name,p)=>{
      calls.push(p.sourceVideoId)
      if(p.sourceVideoId===two && p.catalogScopeKey==='a'.repeat(32))return {success:true,orgId:cfg.orgId,catalogResult:'outside_grant'}
      if(!interrupted){interrupted=true;throw Error('offline')}
      ledger.set(p.sourceVideoId,new Set(['工作台频道任务']))
      return {success:true,orgId:cfg.orgId,catalogResult:'accepted'}
    }}
  await assert.rejects(submitCatalogCandidates(opts),/offline/)
  const resumed=await submitCatalogCandidates(opts)
  assert.equal(resumed.accepted,1);assert.equal(resumed.outsideGrant,1)
  const exhausted=await submitCatalogCandidates(opts)
  assert.equal(exhausted.exhausted,true);assert.equal(exhausted.scopeKey,demand.scopeKey)
  assert.equal((await submitCatalogCandidates(opts)).exhausted,true)
  assert.deepEqual(calls,[two,three,three])
  demand.scopeKey='b'.repeat(32)
  assert.equal((await submitCatalogCandidates(opts)).accepted,1)
  assert.deepEqual(calls,[two,three,three,two])
})

test('eligible-only history starts at the head, resumes after a process restart and rescans when the grant changes',t=>{
  const home=folder(t),channel=chan(coach1),reads=[]
  const contents={head:[one,'older'],older:[two,'oldest'],oldest:[three,null]}
  const open=()=>cursor=>{
    const token=cursor?.continuationCommand.token||'head', [id,next]=contents[token]
    reads.push(token)
    return {entries:[{id}],channelId:coach1,kind:'videos',hasMore:Boolean(next),
      continuation:next?{continuationCommand:{token:next}}:null}
  }
  const scan=(restartKey,maxPages)=>{
    const rotation=openRotation(home,cfg)
    try{
      assert.ok(rotation.acquire())
      if(restartKey)rotation.useEligibleCursor()
      return [...orderedEntries(rotation,channel,'videos',{open,restartKey,maxPages})].map(item=>item.id)
    }finally{rotation.close()}
  }
  assert.deepEqual(scan(undefined,8),[one,two,three]);reads.length=0
  assert.deepEqual(scan('first',1),[one,two]);assert.deepEqual(reads.splice(0),['head','older'])
  assert.deepEqual(scan('first',1),[one,two,three]);assert.deepEqual(reads.splice(0),['head','oldest'])
  assert.deepEqual(scan('changed',1),[one,two]);assert.deepEqual(reads.splice(0),['head','older'])
})
